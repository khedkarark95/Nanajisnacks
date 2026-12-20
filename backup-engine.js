/* Nanaji Snacks Corner POS — Enterprise Persistence & Incremental Backup Engine
 * Zero external dependencies. Runs 100% offline in Android Chrome & Windows Chrome/Edge PWAs.
 * Compatible with Node.js (CommonJS) for automated unit testing.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NSC_BACKUP_ENGINE = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const BACKUP_FORMAT = 'NanajiSnacksCornerBackup';
  const LEGACY_APP_ID = 'NanajiSnacksCornerPWA';
  const BACKUP_SCHEMA_VERSION = 3;
  const DEFAULT_DB_SCHEMA_VERSION = 2;
  const SNAPSHOT_EVERY_CHANGES = 100;
  const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
  const MAX_HISTORY_ENTRIES = 30;
  const MAX_CHANGELOG_RETAIN_AFTER_SNAPSHOT = 500;
  const BACKUP_INTERVAL_MS = 60 * 1000; // 60 seconds

  const BUSINESS_STORES = [
    'menu',
    'categories',
    'priceHistory',
    'orders',
    'bills',
    'payments',
    'expenses',
    'tables',
    'inventory',
    'auditLogs',
    'settings',
    'meta'
  ];

  const DEFAULT_CHECKPOINT = {
    id: 'checkpoint',
    lastSeq: 0,
    lastBackedUpSeq: 0,
    lastSnapshotId: null,
    lastSnapshotFile: null,
    lastSnapshotSeq: 0,
    lastSnapshotAt: null,
    lastIncrementalAt: null,
    lastBackupAt: null,
    changesSinceSnapshot: 0,
    totalSnapshots: 0,
    totalIncrementals: 0,
    recordVersions: {}, // "<store>:<recordId>" -> integer version
    lastError: null,
    lastErrorAt: null,
    inProgressBatch: null, // tracks interrupted write for clean recovery
    rebaselineRequired: false,
    lastRebaselineAt: null
  };

  /* ==================== CHECKSUM (SHA-256 + FALLBACK) ==================== */
  function canonicalStringify(value) {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map(canonicalStringify).join(',') + ']';
    }
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
  }

  // Deterministic 64-bit FNV-1a-based fallback hash (used only if SubtleCrypto is unavailable)
  function fallbackHash(str) {
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  async function computeIntegrity(payload) {
    const text = canonicalStringify(payload);
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      try {
        const buf = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const hex = Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        return { algorithm: 'SHA-256', checksum: hex, byteLength: buf.byteLength };
      } catch (e) {
        // Fall through to deterministic fallback
      }
    }
    const len = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).byteLength : text.length;
    return { algorithm: 'FNV1A-64', checksum: fallbackHash(text), byteLength: len };
  }

  async function verifyIntegrity(envelope, payloadKey) {
    if (!envelope || !envelope.integrity || !envelope.integrity.checksum) {
      return { valid: false, reason: 'Missing integrity metadata' };
    }
    const payload = envelope[payloadKey];
    if (payload === undefined) {
      return { valid: false, reason: `Missing payload key: ${payloadKey}` };
    }
    const algo = envelope.integrity.algorithm || 'SHA-256';
    const text = canonicalStringify(payload);
    let actual = '';
    if (algo === 'SHA-256' && typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      const buf = new TextEncoder().encode(text);
      const digest = await crypto.subtle.digest('SHA-256', buf);
      actual = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } else if (algo === 'FNV1A-64') {
      actual = fallbackHash(text);
    } else {
      return { valid: false, reason: `Unsupported checksum algorithm: ${algo}` };
    }
    if (actual !== envelope.integrity.checksum) {
      return { valid: false, reason: 'Checksum mismatch (file may be corrupted or modified)' };
    }
    return { valid: true, algorithm: algo };
  }

  /* ==================== HELPERS ==================== */
  function dateSlug(iso) {
    return String(iso || new Date().toISOString()).slice(0, 10);
  }

  function makeChangeId(seq) {
    return 'chg_' + String(seq).padStart(8, '0') + '_' + Math.random().toString(36).slice(2, 6);
  }

  function makeSnapshotId(seq, iso) {
    return 'snap_' + dateSlug(iso).replace(/-/g, '') + '_seq' + seq;
  }

  function makeIncrementalId(fromSeq, toSeq, iso) {
    return 'inc_' + dateSlug(iso).replace(/-/g, '') + '_from' + fromSeq + '_to' + toSeq;
  }

  function cloneRecord(rec) {
    if (rec === null || rec === undefined) return null;
    try {
      return JSON.parse(JSON.stringify(rec));
    } catch (e) {
      return rec;
    }
  }

  function isDirectoryPickerSupported() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }

  /* ==================== ENVELOPE BUILDERS ==================== */
  async function buildSnapshotEnvelope(storesObj, upToSeq, options = {}) {
    const createdAt = options.createdAt || new Date().toISOString();
    const snapshotId = options.snapshotId || makeSnapshotId(upToSeq, createdAt);
    const normalizedStores = {};
    const counts = {};
    for (const s of BUSINESS_STORES) {
      const arr = Array.isArray(storesObj[s]) ? storesObj[s].map(cloneRecord) : [];
      normalizedStores[s] = arr;
      counts[s] = arr.length;
    }
    const payload = {
      snapshotId,
      createdAt,
      upToSeq,
      counts,
      stores: normalizedStores
    };
    const integrity = await computeIntegrity(payload);
    return {
      format: BACKUP_FORMAT,
      app: LEGACY_APP_ID, // keeps compatibility markers clear
      type: 'snapshot',
      backupSchemaVersion: BACKUP_SCHEMA_VERSION,
      schemaVersion: options.dbSchemaVersion || DEFAULT_DB_SCHEMA_VERSION,
      exportedAt: createdAt,
      snapshotId,
      upToSeq,
      counts,
      integrity,
      stores: normalizedStores, // backward-compatible top-level stores property
      payload
    };
  }

  async function buildIncrementalEnvelope(changes, fromSeq, toSeq, baseSnapshotId, options = {}) {
    const createdAt = options.createdAt || new Date().toISOString();
    const batchId = options.batchId || makeIncrementalId(fromSeq, toSeq, createdAt);
    const sorted = changes.slice().sort((a, b) => a.seq - b.seq).map((c) => ({
      id: c.id,
      seq: c.seq,
      store: c.store,
      recordId: c.recordId,
      op: c.op, // 'upsert' | 'delete'
      version: c.version || 1,
      ts: c.ts,
      txId: c.txId || null,
      data: c.op === 'delete' ? null : cloneRecord(c.data)
    }));
    const upserts = sorted.filter((c) => c.op === 'upsert').length;
    const deletes = sorted.filter((c) => c.op === 'delete').length;
    const payload = {
      batchId,
      createdAt,
      baseSnapshotId: baseSnapshotId || null,
      fromSeq,
      toSeq,
      counts: { total: sorted.length, upserts, deletes },
      changes: sorted
    };
    const integrity = await computeIntegrity(payload);
    return {
      format: BACKUP_FORMAT,
      type: 'incremental',
      backupSchemaVersion: BACKUP_SCHEMA_VERSION,
      schemaVersion: options.dbSchemaVersion || DEFAULT_DB_SCHEMA_VERSION,
      createdAt,
      batchId,
      baseSnapshotId: baseSnapshotId || null,
      fromSeq,
      toSeq,
      counts: payload.counts,
      integrity,
      payload
    };
  }

  /* ==================== FILE SYSTEM ACCESS HELPERS ==================== */
  async function verifyWriteHandlePermission(handle, requestIfNeeded = false) {
    if (!handle || typeof handle.queryPermission !== 'function') {
      return 'unavailable';
    }
    try {
      const opts = { mode: 'readwrite' };
      const q = await handle.queryPermission(opts);
      if (q === 'granted') return 'granted';
      if (requestIfNeeded && typeof handle.requestPermission === 'function') {
        const r = await handle.requestPermission(opts);
        return r;
      }
      return q; // 'prompt' or 'denied'
    } catch (e) {
      return 'denied';
    }
  }

  async function writeFileAtomicAndVerify(dirHandle, subDirName, fileName, jsonText) {
    const targetDir = subDirName
      ? await dirHandle.getDirectoryHandle(subDirName, { create: true })
      : dirHandle;
    const fileHandle = await targetDir.getFileHandle(fileName, { create: true });

    // FileSystemWritableFileStream writes to a temporary swap file and commits atomically on close().
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(jsonText);
      await writable.close();
    } catch (err) {
      try { await writable.abort(); } catch (_) {}
      throw err;
    }

    // Read-back verification to confirm complete, valid write before advancing checkpoint.
    const writtenFile = await fileHandle.getFile();
    const expectedBytes = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(jsonText).byteLength
      : jsonText.length;
    if (writtenFile.size !== expectedBytes) {
      throw new Error(`Write verification failed for ${fileName}: expected ${expectedBytes} bytes, got ${writtenFile.size}`);
    }
    const readBack = await writtenFile.text();
    const parsed = JSON.parse(readBack);
    return { size: writtenFile.size, parsed };
  }

  async function readJsonFromDir(dirHandle, subDirName, fileName) {
    try {
      const targetDir = subDirName ? await dirHandle.getDirectoryHandle(subDirName, { create: false }) : dirHandle;
      const fh = await targetDir.getFileHandle(fileName, { create: false });
      const file = await fh.getFile();
      return JSON.parse(await file.text());
    } catch (e) {
      return null;
    }
  }

  async function listFilesInSubDir(dirHandle, subDirName) {
    const out = [];
    try {
      const targetDir = subDirName ? await dirHandle.getDirectoryHandle(subDirName, { create: false }) : dirHandle;
      for await (const [name, entry] of targetDir.entries()) {
        if (entry.kind === 'file' && name.endsWith('.json')) {
          out.push({ name, handle: entry });
        }
      }
    } catch (e) {
      // Subdirectory may not exist yet
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /* ==================== VALIDATION & RESTORE ENGINE ==================== */
  async function validateBackupObject(parsed) {
    if (!parsed || typeof parsed !== 'object') {
      return { valid: false, reason: 'File is not a valid JSON object.' };
    }

    // Case 1: New v3 Snapshot
    if (parsed.format === BACKUP_FORMAT && parsed.type === 'snapshot') {
      if (!parsed.payload || !parsed.payload.stores) {
        return { valid: false, reason: 'Snapshot is missing payload.stores.' };
      }
      const check = await verifyIntegrity(parsed, 'payload');
      if (!check.valid) {
        return { valid: false, reason: check.reason };
      }
      return {
        valid: true,
        kind: 'snapshot_v3',
        schemaVersion: parsed.backupSchemaVersion || BACKUP_SCHEMA_VERSION,
        createdAt: parsed.createdAt || parsed.exportedAt,
        upToSeq: parsed.upToSeq || 0,
        snapshotId: parsed.snapshotId || parsed.payload.snapshotId,
        stores: parsed.payload.stores,
        integrity: parsed.integrity
      };
    }

    // Case 2: New v3 Incremental batch
    if (parsed.format === BACKUP_FORMAT && parsed.type === 'incremental') {
      if (!parsed.payload || !Array.isArray(parsed.payload.changes)) {
        return { valid: false, reason: 'Incremental backup is missing payload.changes array.' };
      }
      const check = await verifyIntegrity(parsed, 'payload');
      if (!check.valid) {
        return { valid: false, reason: check.reason };
      }
      return {
        valid: true,
        kind: 'incremental_v3',
        schemaVersion: parsed.backupSchemaVersion || BACKUP_SCHEMA_VERSION,
        createdAt: parsed.createdAt,
        batchId: parsed.batchId || parsed.payload.batchId,
        baseSnapshotId: parsed.baseSnapshotId || parsed.payload.baseSnapshotId || null,
        fromSeq: parsed.fromSeq,
        toSeq: parsed.toSeq,
        changes: parsed.payload.changes,
        integrity: parsed.integrity
      };
    }

    // Case 3: Legacy full JSON backup (NanajiSnacksCornerPWA v2)
    if (parsed.app === LEGACY_APP_ID && parsed.stores && typeof parsed.stores === 'object') {
      return {
        valid: true,
        kind: 'legacy_v2',
        schemaVersion: parsed.schemaVersion || 2,
        createdAt: parsed.exportedAt || null,
        upToSeq: 0,
        snapshotId: 'legacy_' + (parsed.exportedAt || 'unknown'),
        stores: parsed.stores,
        integrity: null
      };
    }

    return { valid: false, reason: 'Unrecognized backup format for Nanaji Snacks Corner POS.' };
  }

  /**
   * Validates snapshot + incremental chain integrity BEFORE restoring:
   * - valid integer sequence ranges (fromSeq <= toSeq)
   * - baseSnapshot presence if incrementals start after seq 1
   * - baseSnapshotId consistency against active snapshot
   * - sequence continuity (detects missing batches / gaps)
   * - manifest cross-check when manifestIncrementals is provided
   */
  function validateBackupChain(baseSnapshot, incrementalBatches, options = {}) {
    const errors = [];
    const warnings = [];
    const baseSeq = baseSnapshot && Number.isFinite(Number(baseSnapshot.upToSeq))
      ? Number(baseSnapshot.upToSeq)
      : 0;
    const baseSnapshotId = baseSnapshot && baseSnapshot.snapshotId
      ? String(baseSnapshot.snapshotId)
      : null;
    const isLegacyBase = !!(baseSnapshot && baseSnapshot.kind === 'legacy_v2');

    const rawBatches = Array.isArray(incrementalBatches) ? incrementalBatches : [];
    const relevant = [];

    for (let i = 0; i < rawBatches.length; i++) {
      const b = rawBatches[i];
      const label = b && (b.fileName || b.batchId) ? String(b.fileName || b.batchId) : `batch[${i}]`;
      if (!b || !Array.isArray(b.changes)) {
        errors.push(`${label}: invalid incremental batch (missing changes array).`);
        continue;
      }
      const fromSeq = Number(b.fromSeq);
      const toSeq = Number(b.toSeq);
      if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) {
        errors.push(`${label}: invalid sequence range (fromSeq=${b.fromSeq}, toSeq=${b.toSeq}).`);
        continue;
      }
      // Batches completely covered by the base snapshot are already included in base stores
      if (baseSnapshot && !isLegacyBase && toSeq <= baseSeq) {
        continue;
      }
      // Validate internal change sequence completeness, bounds, and duplicate conflicts
      if (b.changes.length === 0) {
        errors.push(`${label}: batch declares seq ${fromSeq}..${toSeq} but contains no change entries.`);
        continue;
      }

      const seqMap = new Map();
      let internalInvalid = false;
      for (const c of b.changes) {
        const cSeq = c && c.seq !== undefined ? Number(c.seq) : NaN;
        if (!Number.isInteger(cSeq)) {
          errors.push(`${label}: change entry is missing a valid integer seq number.`);
          internalInvalid = true;
          continue;
        }
        if (cSeq < fromSeq || cSeq > toSeq) {
          errors.push(`${label}: change seq ${cSeq} falls outside declared batch range (${fromSeq}..${toSeq}).`);
          internalInvalid = true;
          continue;
        }
        if (seqMap.has(cSeq)) {
          const prev = seqMap.get(cSeq);
          const sameEntry =
            prev.id === c.id &&
            prev.store === c.store &&
            String(prev.recordId) === String(c.recordId) &&
            prev.op === c.op &&
            canonicalStringify(prev.data === undefined ? null : prev.data) ===
              canonicalStringify(c.data === undefined ? null : c.data);
          if (!sameEntry) {
            errors.push(`${label}: conflicting duplicate entries for seq ${cSeq} (id/store/recordId/op/data mismatch).`);
            internalInvalid = true;
          } else {
            warnings.push(`${label}: exact duplicate entry for seq ${cSeq} (idempotent, will deduplicate).`);
          }
        } else {
          seqMap.set(cSeq, c);
        }
      }

      // Every integer seq inside [fromSeq..toSeq] must be present
      const missingSeqs = [];
      for (let s = fromSeq; s <= toSeq; s++) {
        if (!seqMap.has(s)) missingSeqs.push(s);
      }
      if (missingSeqs.length > 0) {
        errors.push(`${label}: internal sequence gap — missing seq ${missingSeqs.join(', ')} inside declared range ${fromSeq}..${toSeq}.`);
        internalInvalid = true;
      }

      if (internalInvalid) continue;
      relevant.push({ ...b, fromSeq, toSeq, _label: label });
    }

    relevant.sort((a, b) => (a.fromSeq - b.fromSeq) || (a.toSeq - b.toSeq));

    if (!baseSnapshot && relevant.length > 0 && relevant[0].fromSeq > 1) {
      errors.push(`Missing base snapshot: earliest incremental starts at seq ${relevant[0].fromSeq}, so seq 1..${relevant[0].fromSeq - 1} are missing.`);
    }

    let coveredUpTo = baseSeq;
    const seenBatchIds = new Set();

    for (const b of relevant) {
      if (b.batchId) {
        if (seenBatchIds.has(b.batchId)) {
          warnings.push(`${b._label}: duplicate batch ID "${b.batchId}" detected (will deduplicate safely).`);
        } else {
          seenBatchIds.add(b.batchId);
        }
      }

      // Check baseSnapshotId presence & consistency when restoring onto a v3 snapshot
      if (baseSnapshotId && !isLegacyBase) {
        if (!b.baseSnapshotId) {
          errors.push(`${b._label}: missing baseSnapshotId (expected "${baseSnapshotId}").`);
        } else if (String(b.baseSnapshotId) !== baseSnapshotId) {
          errors.push(`${b._label}: baseSnapshotId mismatch (expected "${baseSnapshotId}", found "${b.baseSnapshotId}").`);
        }
      }

      // Check sequence continuity (detect missing batches / gaps)
      if (b.fromSeq > coveredUpTo + 1) {
        errors.push(`Missing incremental batch: sequence gap detected after seq ${coveredUpTo} (next batch ${b._label} starts at seq ${b.fromSeq}; missing seq ${coveredUpTo + 1}..${b.fromSeq - 1}).`);
      } else if (b.fromSeq <= coveredUpTo) {
        warnings.push(`${b._label}: overlaps already-covered seq ${b.fromSeq}..${Math.min(coveredUpTo, b.toSeq)} (idempotent deduplication will apply).`);
      }

      coveredUpTo = Math.max(coveredUpTo, b.toSeq);
    }

    // Optional manifest cross-check: ensure every manifest-indexed incremental after baseSeq is present
    if (Array.isArray(options.manifestIncrementals)) {
      const presentIds = new Set(rawBatches.map((b) => b && b.batchId).filter(Boolean));
      for (const mInc of options.manifestIncrementals) {
        if (!mInc || !mInc.batchId) continue;
        if (baseSnapshot && !isLegacyBase && Number(mInc.toSeq) <= baseSeq) continue;
        if (!presentIds.has(mInc.batchId)) {
          errors.push(`Manifest lists missing incremental file: ${mInc.fileName || mInc.batchId} (seq ${mInc.fromSeq}..${mInc.toSeq}).`);
        }
      }
    }

    const valid = errors.length === 0;
    const status = !valid ? 'incomplete' : (warnings.length > 0 ? 'warning' : 'valid');
    return {
      valid,
      status,
      errors,
      warnings,
      baseSnapshotId,
      baseSeq,
      expectedNextSeq: coveredUpTo + 1,
      appliedBatches: relevant
    };
  }

  /**
   * Reconstructs full store state from a validated base snapshot (optional if starting fresh)
   * plus an array of validated incremental batches, handling tombstones and idempotent dedup.
   */
  function replaySnapshotAndIncrementals(baseStores, incrementalBatches) {
    const storeMaps = {};
    for (const s of BUSINESS_STORES) {
      storeMaps[s] = new Map();
      const baseArr = baseStores && Array.isArray(baseStores[s]) ? baseStores[s] : [];
      for (const rec of baseArr) {
        if (rec && rec.id !== undefined) {
          storeMaps[s].set(String(rec.id), cloneRecord(rec));
        }
      }
    }

    // Deduplicate & order all incremental changes strictly by seq (fallback: ts + id)
    const seenChangeIds = new Set();
    const allChanges = [];
    const sortedBatches = (incrementalBatches || []).slice().sort((a, b) => (a.fromSeq || 0) - (b.fromSeq || 0));

    for (const batch of sortedBatches) {
      const list = Array.isArray(batch.changes) ? batch.changes : [];
      for (const chg of list) {
        if (!chg || !chg.store || chg.recordId === undefined) continue;
        const dedupKey = chg.id || `${chg.seq}:${chg.store}:${chg.recordId}:${chg.op}`;
        if (seenChangeIds.has(dedupKey)) continue;
        seenChangeIds.add(dedupKey);
        allChanges.push(chg);
      }
    }

    allChanges.sort((a, b) => {
      if ((a.seq || 0) !== (b.seq || 0)) return (a.seq || 0) - (b.seq || 0);
      return String(a.ts || '').localeCompare(String(b.ts || ''));
    });

    let upsertsApplied = 0;
    let tombstonesApplied = 0;
    for (const chg of allChanges) {
      if (!storeMaps[chg.store]) continue;
      const key = String(chg.recordId);
      if (chg.op === 'delete') {
        if (storeMaps[chg.store].delete(key)) tombstonesApplied++;
        else tombstonesApplied++;
      } else if (chg.op === 'upsert' && chg.data) {
        storeMaps[chg.store].set(key, cloneRecord(chg.data));
        upsertsApplied++;
      }
    }

    const reconstructed = {};
    for (const s of BUSINESS_STORES) {
      reconstructed[s] = Array.from(storeMaps[s].values());
    }

    return {
      stores: reconstructed,
      stats: {
        batchesApplied: sortedBatches.length,
        uniqueChangesApplied: allChanges.length,
        upsertsApplied,
        tombstonesApplied,
        highestSeq: allChanges.length ? (allChanges[allChanges.length - 1].seq || 0) : 0
      }
    };
  }

  /**
   * Computes non-destructive merge summary between incoming reconstructed stores and existing stores.
   */
  function summarizeRestoreDiff(existingStores, incomingStores) {
    const summary = {};
    let totalIncoming = 0;
    let totalNew = 0;
    let totalDuplicates = 0;
    for (const s of BUSINESS_STORES) {
      const existingIds = new Set((existingStores[s] || []).map((r) => String(r.id)));
      const inc = Array.isArray(incomingStores[s]) ? incomingStores[s] : [];
      const dup = inc.filter((r) => r && existingIds.has(String(r.id))).length;
      const fresh = inc.length - dup;
      summary[s] = { existing: existingIds.size, incoming: inc.length, newCount: fresh, duplicateCount: dup };
      totalIncoming += inc.length;
      totalNew += fresh;
      totalDuplicates += dup;
    }
    return { stores: summary, totalIncoming, totalNew, totalDuplicates };
  }

  /* ==================== BACKUP CONTROLLER (BROWSER RUNTIME) ==================== */
  function createBackupController(deps) {
    // deps: { db, getCheckpoint, saveCheckpoint, getHistory, saveHistory, getPendingChanges,
    //         pruneChangeLogUpTo, onStatusChange, logEvent }
    let folderHandle = null;
    let folderStatus = isDirectoryPickerSupported() ? 'not_selected' : 'unsupported'; // 'connected'|'prompt'|'denied'|'not_selected'|'unsupported'
    let isRunning = false;
    let pendingTrigger = false;
    let debounceTimer = null;
    let intervalTimer = null;
    let checkpoint = { ...DEFAULT_CHECKPOINT };
    let history = [];
    let listenersBound = false;

    function emitStatus() {
      if (typeof deps.onStatusChange === 'function') {
        deps.onStatusChange(getStatusSnapshot());
      }
    }

    function getStatusSnapshot() {
      const pending = Math.max(0, (checkpoint.lastSeq || 0) - (checkpoint.lastBackedUpSeq || 0));
      return {
        supported: isDirectoryPickerSupported(),
        folderStatus,
        folderName: folderHandle ? (folderHandle.name || 'Selected Folder') : null,
        isRunning,
        lastBackupAt: checkpoint.lastBackupAt,
        lastSnapshotAt: checkpoint.lastSnapshotAt,
        lastIncrementalAt: checkpoint.lastIncrementalAt,
        lastSeq: checkpoint.lastSeq || 0,
        lastBackedUpSeq: checkpoint.lastBackedUpSeq || 0,
        pendingChanges: pending,
        changesSinceSnapshot: checkpoint.changesSinceSnapshot || 0,
        totalSnapshots: checkpoint.totalSnapshots || 0,
        totalIncrementals: checkpoint.totalIncrementals || 0,
        lastError: checkpoint.lastError,
        lastErrorAt: checkpoint.lastErrorAt,
        rebaselineRequired: !!checkpoint.rebaselineRequired,
        lastRebaselineAt: checkpoint.lastRebaselineAt || null,
        history: history.slice(0, 15)
      };
    }

    async function loadState() {
      const savedCp = await deps.getCheckpoint();
      if (savedCp && savedCp.id === 'checkpoint') {
        checkpoint = { ...DEFAULT_CHECKPOINT, ...savedCp, recordVersions: savedCp.recordVersions || {} };
      } else {
        checkpoint = { ...DEFAULT_CHECKPOINT, recordVersions: {} };
        await deps.saveCheckpoint(checkpoint);
      }
      // Reconcile lastSeq against existing changeLog rows so a stale checkpoint
      // can never cause a unique by_seq ConstraintError on future writes.
      if (typeof deps.getPendingChanges === 'function') {
        try {
          const allChg = await deps.getPendingChanges(0);
          let maxSeq = Number(checkpoint.lastSeq) || 0;
          for (const c of (allChg || [])) {
            const s = Number(c && c.seq) || 0;
            if (s > maxSeq) maxSeq = s;
          }
          if (maxSeq > (Number(checkpoint.lastSeq) || 0)) {
            checkpoint.lastSeq = maxSeq;
            await deps.saveCheckpoint(checkpoint);
          }
        } catch (err) {
          // Non-fatal: keep loaded checkpoint if changeLog read fails
        }
      }
      const savedHist = await deps.getHistory();
      history = Array.isArray(savedHist) ? savedHist : [];

      if (isDirectoryPickerSupported()) {
        folderHandle = await deps.loadHandle();
        if (folderHandle) {
          const perm = await verifyWriteHandlePermission(folderHandle, false);
          folderStatus = perm === 'granted' ? 'connected' : (perm === 'prompt' ? 'prompt' : 'denied');
        } else {
          folderStatus = 'not_selected';
        }
      } else {
        folderStatus = 'unsupported';
      }
      emitStatus();
      return getStatusSnapshot();
    }

    // PURE / NON-MUTATING: computes the next changeLog record and staged checkpoint copy.
    // The live in-memory `checkpoint` MUST NOT be mutated until IndexedDB tx.oncomplete fires
    // and calls `syncCheckpointFromTx(stagedCheckpoint)`.
    function nextChangeMeta(store, recordId, op, data, txId, baseCheckpoint) {
      const sourceCp = baseCheckpoint || checkpoint;
      const staged = cloneRecord(sourceCp) || { ...DEFAULT_CHECKPOINT, recordVersions: {} };
      if (!staged.recordVersions || typeof staged.recordVersions !== 'object') {
        staged.recordVersions = {};
      }
      staged.lastSeq = (Number(staged.lastSeq) || 0) + 1;
      const seq = staged.lastSeq;
      const vKey = `${store}:${recordId}`;
      const nextVer = (Number(staged.recordVersions[vKey]) || 0) + 1;
      staged.recordVersions[vKey] = nextVer;
      return {
        change: {
          id: makeChangeId(seq),
          seq,
          store,
          recordId: String(recordId),
          op, // 'upsert' | 'delete'
          version: nextVer,
          ts: new Date().toISOString(),
          txId: txId || null,
          data: op === 'delete' ? null : cloneRecord(data)
        },
        checkpoint: staged
      };
    }

    function syncCheckpointFromTx(cp) {
      if (cp && Number(cp.lastSeq) >= (Number(checkpoint.lastSeq) || 0)) {
        checkpoint = { ...DEFAULT_CHECKPOINT, ...cloneRecord(cp), recordVersions: cloneRecord(cp.recordVersions || {}) };
      }
    }

    async function appendHistory(entry) {
      history.unshift(entry);
      if (history.length > MAX_HISTORY_ENTRIES) history.length = MAX_HISTORY_ENTRIES;
      await deps.saveHistory(history);
    }

    async function selectFolder() {
      if (!isDirectoryPickerSupported()) {
        folderStatus = 'unsupported';
        emitStatus();
        return { ok: false, reason: 'unsupported' };
      }
      try {
        const picked = await window.showDirectoryPicker({ mode: 'readwrite', id: 'nanaji-pos-backup' });
        const perm = await verifyWriteHandlePermission(picked, true);
        if (perm !== 'granted') {
          folderStatus = perm === 'prompt' ? 'prompt' : 'denied';
          emitStatus();
          return { ok: false, reason: 'permission_denied' };
        }
        folderHandle = picked;
        folderStatus = 'connected';
        await deps.saveHandle(picked);
        checkpoint.lastError = null;
        checkpoint.lastErrorAt = null;
        await deps.saveCheckpoint(checkpoint);
        emitStatus();
        // Run an immediate backup to seed/sync the newly connected folder
        const res = await runBackup({ reason: 'folder_selected' });
        return { ok: true, folderName: picked.name || 'Selected Folder', backupResult: res };
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { ok: false, reason: 'cancelled' };
        }
        checkpoint.lastError = err && err.message ? err.message : String(err);
        checkpoint.lastErrorAt = new Date().toISOString();
        await deps.saveCheckpoint(checkpoint);
        emitStatus();
        return { ok: false, reason: checkpoint.lastError };
      }
    }

    async function reconnectFolder() {
      if (!folderHandle) return selectFolder();
      const perm = await verifyWriteHandlePermission(folderHandle, true);
      folderStatus = perm === 'granted' ? 'connected' : (perm === 'prompt' ? 'prompt' : 'denied');
      if (folderStatus === 'connected') {
        checkpoint.lastError = null;
        checkpoint.lastErrorAt = null;
        await deps.saveCheckpoint(checkpoint);
        emitStatus();
        const res = await runBackup({ reason: 'reconnected' });
        return { ok: true, backupResult: res };
      }
      emitStatus();
      return { ok: false, reason: 'permission_denied' };
    }

    function needsFullSnapshot(forceFull) {
      if (forceFull) return true;
      if (checkpoint.rebaselineRequired) return true;
      if (!checkpoint.lastSnapshotId || !checkpoint.lastSnapshotAt) return true;
      if ((checkpoint.changesSinceSnapshot || 0) >= SNAPSHOT_EVERY_CHANGES) return true;
      const age = Date.now() - new Date(checkpoint.lastSnapshotAt).getTime();
      if (age >= SNAPSHOT_MAX_AGE_MS) return true;
      return false;
    }

    async function updateFolderManifest(manifestPatch) {
      const existing = (await readJsonFromDir(folderHandle, null, 'nanaji-backup-manifest.json')) || {
        format: BACKUP_FORMAT,
        backupSchemaVersion: BACKUP_SCHEMA_VERSION,
        createdAt: new Date().toISOString(),
        latestSnapshot: null,
        snapshots: [],
        incrementals: []
      };
      existing.updatedAt = new Date().toISOString();
      if (manifestPatch.snapshot) {
        existing.latestSnapshot = manifestPatch.snapshot;
        if (!existing.snapshots.some((s) => s.snapshotId === manifestPatch.snapshot.snapshotId)) {
          existing.snapshots.push(manifestPatch.snapshot);
        }
        // Keep manifest snapshot index compact (files themselves remain in snapshots/)
        if (existing.snapshots.length > 30) existing.snapshots = existing.snapshots.slice(-30);
      }
      if (manifestPatch.incremental) {
        if (!existing.incrementals.some((i) => i.batchId === manifestPatch.incremental.batchId)) {
          existing.incrementals.push(manifestPatch.incremental);
        }
        if (existing.incrementals.length > 500) existing.incrementals = existing.incrementals.slice(-500);
      }
      const text = JSON.stringify(existing, null, 2);
      await writeFileAtomicAndVerify(folderHandle, null, 'nanaji-backup-manifest.json', text);
      return existing;
    }

    async function runBackup(options = {}) {
      if (isRunning) {
        pendingTrigger = true;
        return { ok: false, skipped: true, reason: 'busy' };
      }
      if (!folderHandle || !isDirectoryPickerSupported()) {
        emitStatus();
        return { ok: false, skipped: true, reason: isDirectoryPickerSupported() ? 'no_folder' : 'unsupported' };
      }

      const perm = await verifyWriteHandlePermission(folderHandle, false);
      if (perm !== 'granted') {
        folderStatus = perm === 'prompt' ? 'prompt' : 'denied';
        emitStatus();
        return { ok: false, skipped: true, reason: 'permission_required' };
      }
      folderStatus = 'connected';

      isRunning = true;
      emitStatus();

      try {
        // Check if there is anything pending (or if we need an initial/forced snapshot)
        const pendingChanges = await deps.getPendingChanges(checkpoint.lastBackedUpSeq || 0);
        const forceFull = !!options.forceFull;
        const doSnapshot = needsFullSnapshot(forceFull);

        if (!doSnapshot && pendingChanges.length === 0) {
          return { ok: true, skipped: true, reason: 'up_to_date' };
        }

        const nowIso = new Date().toISOString();

        if (doSnapshot) {
          const allStores = await deps.db.exportAll();
          const upToSeq = pendingChanges.length
            ? Math.max(checkpoint.lastSeq || 0, pendingChanges[pendingChanges.length - 1].seq)
            : (checkpoint.lastSeq || 0);
          const env = await buildSnapshotEnvelope(allStores.stores, upToSeq, {
            createdAt: nowIso,
            dbSchemaVersion: allStores.schemaVersion
          });
          const fileName = `${env.snapshotId}.json`;
          const jsonText = JSON.stringify(env, null, 2);

          // Mark in-progress batch before write
          checkpoint.inProgressBatch = { type: 'snapshot', fileName, upToSeq, startedAt: nowIso };
          await deps.saveCheckpoint(checkpoint);

          // Atomic write + read-back verification
          const verified = await writeFileAtomicAndVerify(folderHandle, 'snapshots', fileName, jsonText);
          const vCheck = await verifyIntegrity(verified.parsed, 'payload');
          if (!vCheck.valid) throw new Error('Snapshot read-back integrity check failed: ' + vCheck.reason);

          await updateFolderManifest({
            snapshot: {
              snapshotId: env.snapshotId,
              fileName: `snapshots/${fileName}`,
              createdAt: nowIso,
              upToSeq,
              checksum: env.integrity.checksum,
              algorithm: env.integrity.algorithm,
              sizeBytes: verified.size,
              counts: env.counts
            }
          });

          // ONLY advance checkpoint after verified write + manifest update succeed
          checkpoint.lastSnapshotId = env.snapshotId;
          checkpoint.lastSnapshotFile = `snapshots/${fileName}`;
          checkpoint.lastSnapshotSeq = upToSeq;
          checkpoint.lastSnapshotAt = nowIso;
          checkpoint.lastSeq = Math.max(checkpoint.lastSeq || 0, upToSeq);
          checkpoint.lastBackedUpSeq = Math.max(checkpoint.lastBackedUpSeq || 0, upToSeq);
          checkpoint.lastBackupAt = nowIso;
          checkpoint.changesSinceSnapshot = 0;
          checkpoint.totalSnapshots = (checkpoint.totalSnapshots || 0) + 1;
          checkpoint.lastError = null;
          checkpoint.lastErrorAt = null;
          checkpoint.inProgressBatch = null;
          checkpoint.rebaselineRequired = false;
          await deps.saveCheckpoint(checkpoint);

          // Safely prune very old changelog entries well behind the snapshot
          if (typeof deps.pruneChangeLogUpTo === 'function' && upToSeq > MAX_CHANGELOG_RETAIN_AFTER_SNAPSHOT) {
            await deps.pruneChangeLogUpTo(upToSeq - MAX_CHANGELOG_RETAIN_AFTER_SNAPSHOT);
          }

          await appendHistory({
            id: env.snapshotId,
            type: 'snapshot',
            ts: nowIso,
            fileName: `snapshots/${fileName}`,
            records: env.counts.bills || 0,
            changes: pendingChanges.length,
            sizeBytes: verified.size,
            status: 'ok'
          });

          return { ok: true, type: 'snapshot', fileName, sizeBytes: verified.size, upToSeq };
        }

        // Incremental batch backup
        const fromSeq = pendingChanges[0].seq;
        const toSeq = pendingChanges[pendingChanges.length - 1].seq;
        const env = await buildIncrementalEnvelope(
          pendingChanges,
          fromSeq,
          toSeq,
          checkpoint.lastSnapshotId,
          { createdAt: nowIso, dbSchemaVersion: DEFAULT_DB_SCHEMA_VERSION }
        );
        const fileName = `${env.batchId}.json`;
        const jsonText = JSON.stringify(env, null, 2);

        checkpoint.inProgressBatch = { type: 'incremental', fileName, fromSeq, toSeq, startedAt: nowIso };
        await deps.saveCheckpoint(checkpoint);

        const verified = await writeFileAtomicAndVerify(folderHandle, 'incrementals', fileName, jsonText);
        const vCheck = await verifyIntegrity(verified.parsed, 'payload');
        if (!vCheck.valid) throw new Error('Incremental read-back integrity check failed: ' + vCheck.reason);

        await updateFolderManifest({
          incremental: {
            batchId: env.batchId,
            fileName: `incrementals/${fileName}`,
            baseSnapshotId: env.baseSnapshotId,
            createdAt: nowIso,
            fromSeq,
            toSeq,
            counts: env.counts,
            checksum: env.integrity.checksum,
            algorithm: env.integrity.algorithm,
            sizeBytes: verified.size
          }
        });

        // ONLY advance checkpoint after verified write + manifest update succeed
        checkpoint.lastBackedUpSeq = toSeq;
        checkpoint.lastIncrementalAt = nowIso;
        checkpoint.lastBackupAt = nowIso;
        checkpoint.changesSinceSnapshot = (checkpoint.changesSinceSnapshot || 0) + pendingChanges.length;
        checkpoint.totalIncrementals = (checkpoint.totalIncrementals || 0) + 1;
        checkpoint.lastError = null;
        checkpoint.lastErrorAt = null;
        checkpoint.inProgressBatch = null;
        await deps.saveCheckpoint(checkpoint);

        await appendHistory({
          id: env.batchId,
          type: 'incremental',
          ts: nowIso,
          fileName: `incrementals/${fileName}`,
          changes: pendingChanges.length,
          sizeBytes: verified.size,
          status: 'ok'
        });

        return { ok: true, type: 'incremental', fileName, sizeBytes: verified.size, fromSeq, toSeq, count: pendingChanges.length };
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        // CRITICAL: do NOT advance lastBackedUpSeq on failure
        checkpoint.lastError = msg;
        checkpoint.lastErrorAt = new Date().toISOString();
        await deps.saveCheckpoint(checkpoint);
        await appendHistory({
          id: 'err_' + Date.now(),
          type: 'error',
          ts: checkpoint.lastErrorAt,
          error: msg,
          status: 'failed'
        });
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
          folderStatus = 'prompt';
        }
        return { ok: false, error: msg };
      } finally {
        isRunning = false;
        emitStatus();
        if (pendingTrigger) {
          pendingTrigger = false;
          setTimeout(() => runBackup({ reason: 'queued' }), 1500);
        }
      }
    }

    function scheduleDebouncedBackup(delayMs = 1800) {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        runBackup({ reason: 'operation' });
      }, delayMs);
    }

    function startScheduler() {
      if (intervalTimer) return;
      intervalTimer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          runBackup({ reason: 'interval_60s' });
        }
      }, BACKUP_INTERVAL_MS);

      if (!listenersBound && typeof document !== 'undefined') {
        listenersBound = true;
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            runBackup({ reason: 'visibility_resume' });
          }
        });
        window.addEventListener('online', () => {
          runBackup({ reason: 'online_resume' });
        });
      }
    }

    async function rebaselineAfterReplace({ sourceLabel } = {}) {
      const nowIso = new Date().toISOString();
      // Advance lastSeq monotonically so new backup files never collide with pre-restore files
      const nextSeq = (Number(checkpoint.lastSeq) || 0) + 1;
      checkpoint = {
        ...DEFAULT_CHECKPOINT,
        lastSeq: nextSeq,
        lastBackedUpSeq: 0,
        lastSnapshotId: null,
        lastSnapshotFile: null,
        lastSnapshotSeq: 0,
        lastSnapshotAt: null,
        lastIncrementalAt: null,
        lastBackupAt: checkpoint.lastBackupAt,
        changesSinceSnapshot: 0,
        totalSnapshots: checkpoint.totalSnapshots || 0,
        totalIncrementals: checkpoint.totalIncrementals || 0,
        recordVersions: {},
        lastError: null,
        lastErrorAt: null,
        inProgressBatch: null,
        rebaselineRequired: true,
        lastRebaselineAt: nowIso
      };
      await deps.saveCheckpoint(checkpoint);
      await appendHistory({
        id: 'rebaseline_' + Date.now(),
        type: 'rebaseline',
        ts: nowIso,
        source: sourceLabel || 'restore',
        status: 'ok'
      });
      emitStatus();

      // Immediately write a fresh full snapshot if the backup folder is connected & granted
      if (folderHandle && isDirectoryPickerSupported()) {
        const perm = await verifyWriteHandlePermission(folderHandle, false);
        if (perm === 'granted') {
          const snapRes = await runBackup({ forceFull: true, reason: 'post_replace_rebaseline' });
          return { ok: true, rebaselinedNow: !!(snapRes && snapRes.ok), backupResult: snapRes };
        }
      }
      return { ok: true, rebaselinedNow: false, pendingFolderRebaseline: true };
    }

    async function readBackupChainFromFolder() {
      if (!folderHandle) return { ok: false, reason: 'No backup folder connected.' };
      const perm = await verifyWriteHandlePermission(folderHandle, false);
      if (perm !== 'granted') return { ok: false, reason: 'Folder permission required.' };

      const manifest = await readJsonFromDir(folderHandle, null, 'nanaji-backup-manifest.json');
      const snapFiles = await listFilesInSubDir(folderHandle, 'snapshots');
      const incFiles = await listFilesInSubDir(folderHandle, 'incrementals');
      if (!snapFiles.length && !incFiles.length) {
        return { ok: false, reason: 'No backup files found in the selected folder.' };
      }

      // Pick the latest valid snapshot
      let latestSnap = null;
      for (let i = snapFiles.length - 1; i >= 0; i--) {
        try {
          const file = await snapFiles[i].handle.getFile();
          const parsed = JSON.parse(await file.text());
          const val = await validateBackupObject(parsed);
          if (val.valid && val.kind === 'snapshot_v3') {
            latestSnap = { fileName: snapFiles[i].name, ...val };
            break;
          }
        } catch (e) { /* skip unreadable snapshot, try previous valid one */ }
      }

      const validIncs = [];
      const skippedErrors = [];
      for (const f of incFiles) {
        try {
          const file = await f.handle.getFile();
          const parsed = JSON.parse(await file.text());
          const val = await validateBackupObject(parsed);
          if (!val.valid || val.kind !== 'incremental_v3') {
            skippedErrors.push(`${f.name}: ${val.reason || 'invalid'}`);
            continue;
          }
          validIncs.push({ fileName: f.name, ...val });
        } catch (e) {
          skippedErrors.push(`${f.name}: ${e.message}`);
        }
      }

      // Validate chain continuity, baseSnapshotId, ordering, and manifest completeness
      const chainValidation = validateBackupChain(latestSnap, validIncs, {
        manifestIncrementals: manifest && Array.isArray(manifest.incrementals) ? manifest.incrementals : undefined
      });
      if (skippedErrors.length > 0) {
        chainValidation.warnings.push(...skippedErrors);
      }

      const replayed = replaySnapshotAndIncrementals(
        latestSnap ? latestSnap.stores : {},
        chainValidation.appliedBatches
      );
      return {
        ok: true,
        source: 'folder',
        snapshot: latestSnap,
        incrementals: chainValidation.appliedBatches,
        skippedErrors,
        chainValidation,
        reconstructedStores: replayed.stores,
        replayStats: replayed.stats
      };
    }

    return {
      loadState,
      getStatusSnapshot,
      getCheckpoint: () => cloneRecord(checkpoint),
      nextChangeMeta,
      syncCheckpointFromTx,
      rebaselineAfterReplace,
      selectFolder,
      reconnectFolder,
      runBackup,
      scheduleDebouncedBackup,
      startScheduler,
      readBackupChainFromFolder
    };
  }

  return {
    BACKUP_FORMAT,
    LEGACY_APP_ID,
    BACKUP_SCHEMA_VERSION,
    BUSINESS_STORES,
    DEFAULT_CHECKPOINT,
    SNAPSHOT_EVERY_CHANGES,
    SNAPSHOT_MAX_AGE_MS,
    BACKUP_INTERVAL_MS,
    canonicalStringify,
    computeIntegrity,
    verifyIntegrity,
    isDirectoryPickerSupported,
    buildSnapshotEnvelope,
    buildIncrementalEnvelope,
    verifyWriteHandlePermission,
    writeFileAtomicAndVerify,
    validateBackupObject,
    validateBackupChain,
    replaySnapshotAndIncrementals,
    summarizeRestoreDiff,
    createBackupController
  };
});
