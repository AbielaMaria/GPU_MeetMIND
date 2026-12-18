/*
 * Vidatha local audio store (Stage 1)
 *
 * A durable, on-device copy of every recording, kept in IndexedDB while the
 * recording is being made. Think of it as a notebook next to the whiteboard
 * (the in-memory chunk array in app.js): if the tab crashes, the notebook
 * is still on the desk.
 *
 * Audio format stored: PCM16, mono, 16 kHz, exactly what app.js already
 * produces. Chunks are written as ~1 second segments, not one record per
 * 85 ms audio callback.
 *
 * Rules this module enforces:
 *   - Nothing here ever throws into the audio callback.
 *   - Audio is only deleted when (a) the user cancels, or (b) it has been
 *     marked "verified" by the backend AND 72 hours have passed.
 *
 * Public API: window.VidathaStore
 */
(function (global) {
    "use strict";

    var DB_NAME = "vidatha-audio";
    var DB_VERSION = 1;
    var SAMPLE_RATE = 16000;
    var BYTES_PER_SECOND = SAMPLE_RATE * 2;          // PCM16 mono
    var SEGMENT_BYTES = BYTES_PER_SECOND;            // ~1 s per stored chunk
    var RETENTION_MS = 72 * 60 * 60 * 1000;          // 72 hours
    var STALE_RECORDING_MS = 60 * 1000;              // see markInterrupted
    var LOW_STORAGE_BYTES = 500 * 1024 * 1024;       // warn below 500 MB
    var CRITICAL_STORAGE_BYTES = 100 * 1024 * 1024;  // strong warning

    var dbPromise = null;
    var session = null;       // the recording currently being captured
    var lastStopped = null;   // recording awaiting backend verification
    var writeQueue = Promise.resolve();
    var onError = null;
    var errorReported = false;

    function reportError(message, error) {
        try {
            if (typeof onError === "function") onError(message, error);
        } catch (e) { /* never throw from error reporting */ }
        if (global.console) console.warn("[VidathaStore] " + message, error || "");
    }

    // ------------------------------------------------------------
    // IndexedDB plumbing
    // ------------------------------------------------------------

    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(function (resolve, reject) {
            if (!global.indexedDB) {
                reject(new Error("IndexedDB is not available in this browser."));
                return;
            }
            var request = global.indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = function () {
                var db = request.result;
                if (!db.objectStoreNames.contains("recordings")) {
                    var recordings = db.createObjectStore("recordings", { keyPath: "recordingId" });
                    recordings.createIndex("status", "status", { unique: false });
                }
                if (!db.objectStoreNames.contains("chunks")) {
                    db.createObjectStore("chunks", { keyPath: ["recordingId", "seq"] });
                }
            };
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error); };
            request.onblocked = function () { reject(new Error("IndexedDB open was blocked.")); };
        });
        dbPromise.catch(function () { dbPromise = null; });
        return dbPromise;
    }

    function wrap(request) {
        return new Promise(function (resolve, reject) {
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error); };
        });
    }

    function txDone(tx) {
        return new Promise(function (resolve, reject) {
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error); };
            tx.onabort = function () { reject(tx.error || new Error("Transaction aborted.")); };
        });
    }

    function newId() {
        if (global.crypto && typeof global.crypto.randomUUID === "function") {
            return global.crypto.randomUUID();
        }
        return "rec-" + Date.now().toString(36) + "-" +
            Math.random().toString(36).slice(2, 10);
    }

    // Serialize all writes so chunks land in order even if one is slow.
    function enqueue(task) {
        var run = writeQueue.then(task);
        writeQueue = run.catch(function () { /* keep the queue alive */ });
        return run;
    }

    // ------------------------------------------------------------
    // Recording session
    // ------------------------------------------------------------

    /** Create the recording entry. Returns the recording ID. */
    function beginRecording(meta) {
        meta = meta || {};
        var record = {
            recordingId: newId(),
            template: meta.template || "meeting",
            audioMode: meta.audioMode || "microphone",
            sampleRate: SAMPLE_RATE,
            channels: 1,
            format: "pcm_s16le",
            status: "recording",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            stoppedAt: null,
            chunkCount: 0,
            totalBytes: 0,
            verifiedAt: null,
            expiresAt: null,
            backend: null,
            asr: null,
            writeErrors: 0
        };
        session = { record: record, pending: [], pendingBytes: 0, nextSeq: 0 };
        errorReported = false;
        return enqueue(function () {
            return open().then(function (db) {
                var tx = db.transaction("recordings", "readwrite");
                tx.objectStore("recordings").put(record);
                return txDone(tx);
            });
        }).then(function () {
            return record.recordingId;
        }, function (error) {
            // Recording must still work without local storage.
            session = null;
            throw error;
        });
    }

    /** Called from the audio callback. Copies the buffer; never throws. */
    function appendPcm(buffer) {
        try {
            if (!session || !buffer || !buffer.byteLength) return;
            session.pending.push(buffer.slice(0));
            session.pendingBytes += buffer.byteLength;
            if (session.pendingBytes >= SEGMENT_BYTES) flushPending();
        } catch (error) {
            reportError("appendPcm failed", error);
        }
    }

    // Turn the pending buffers into one stored chunk (queued write).
    function flushPending(target) {
        var s = target || session;
        if (!s || !s.pendingBytes) return Promise.resolve();
        var merged = new Uint8Array(s.pendingBytes);
        var offset = 0;
        s.pending.forEach(function (part) {
            merged.set(new Uint8Array(part), offset);
            offset += part.byteLength;
        });
        s.pending = [];
        s.pendingBytes = 0;
        var seq = s.nextSeq++;
        var record = s.record;
        var bytes = merged.byteLength;
        return enqueue(function () {
            return open().then(function (db) {
                var tx = db.transaction(["chunks", "recordings"], "readwrite");
                tx.objectStore("chunks").put({
                    recordingId: record.recordingId,
                    seq: seq,
                    bytes: bytes,
                    data: merged.buffer
                });
                record.chunkCount = seq + 1;
                record.totalBytes += bytes;
                record.updatedAt = Date.now();
                tx.objectStore("recordings").put(record);
                return txDone(tx);
            });
        }).catch(function (error) {
            // Typically QuotaExceededError. Report once, keep recording.
            record.writeErrors = (record.writeErrors || 0) + 1;
            if (!errorReported) {
                errorReported = true;
                reportError("Could not save audio locally: " +
                    (error && error.name ? error.name : error), error);
            }
        });
    }

    /** Best-effort synchronous-ish flush, used on pagehide / tab hidden. */
    function flushNow() {
        try { return flushPending(); } catch (e) { return Promise.resolve(); }
    }

    /** Stop: flush the tail, mark the recording complete on this device. */
    function endRecording() {
        var s = session;
        if (!s) return Promise.resolve(null);
        session = null;
        return flushPending(s).then(function () {
            return enqueue(function () {
                return open().then(function (db) {
                    s.record.status = "stopped";
                    s.record.stoppedAt = Date.now();
                    s.record.updatedAt = Date.now();
                    var tx = db.transaction("recordings", "readwrite");
                    tx.objectStore("recordings").put(s.record);
                    return txDone(tx);
                });
            });
        }).then(function () {
            lastStopped = s.record.recordingId;
            return s.record;
        });
    }

    /** Cancel: the user discarded the recording, so the local copy goes too. */
    function discardCurrent() {
        var s = session;
        session = null;
        if (!s) return Promise.resolve();
        return deleteRecording(s.record.recordingId);
    }

    /** Set details learned after recording began (saved with the next chunk). */
    function updateCurrentMeta(changes) {
        if (!session) return;
        Object.keys(changes || {}).forEach(function (key) {
            session.record[key] = changes[key];
        });
    }

    function currentRecordingId() {
        return session ? session.record.recordingId : null;
    }

    function pendingVerificationId() {
        return lastStopped;
    }

    // ------------------------------------------------------------
    // Reading
    // ------------------------------------------------------------

    function getRecording(recordingId) {
        return open().then(function (db) {
            return wrap(db.transaction("recordings").objectStore("recordings").get(recordingId));
        });
    }

    function listRecordings(statuses) {
        return open().then(function (db) {
            return wrap(db.transaction("recordings").objectStore("recordings").getAll());
        }).then(function (all) {
            if (statuses && statuses.length) {
                all = all.filter(function (r) { return statuses.indexOf(r.status) !== -1; });
            }
            return all.sort(function (a, b) { return a.createdAt - b.createdAt; });
        });
    }

    // Visit chunks in sequence order without loading them all at once.
    function iterateChunks(recordingId, visit) {
        return open().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx = db.transaction("chunks");
                var range = global.IDBKeyRange.bound([recordingId, 0], [recordingId, Infinity]);
                var cursorRequest = tx.objectStore("chunks").openCursor(range);
                cursorRequest.onsuccess = function () {
                    var cursor = cursorRequest.result;
                    if (!cursor) return;
                    try { visit(cursor.value); } catch (e) { reject(e); return; }
                    cursor.continue();
                };
                tx.oncomplete = function () { resolve(); };
                tx.onerror = function () { reject(tx.error); };
                tx.onabort = function () { reject(tx.error || new Error("Read aborted.")); };
            });
        });
    }

    /**
     * Check that chunks 0..n-1 are all present and add up to the byte total
     * recorded for the session. Returns { ok, chunks, bytes, missing[] }.
     */
    function verifyIntegrity(recordingId) {
        return getRecording(recordingId).then(function (record) {
            if (!record) return { ok: false, chunks: 0, bytes: 0, missing: [], reason: "not_found" };
            var seen = [];
            var bytes = 0;
            return iterateChunks(recordingId, function (chunk) {
                seen.push(chunk.seq);
                bytes += chunk.bytes;
            }).then(function () {
                var missing = [];
                for (var i = 0; i < record.chunkCount; i++) {
                    if (seen.indexOf(i) === -1) missing.push(i);
                }
                return {
                    ok: missing.length === 0 && bytes === record.totalBytes,
                    chunks: seen.length,
                    bytes: bytes,
                    missing: missing
                };
            });
        });
    }

    function wavHeader(dataBytes) {
        var buffer = new ArrayBuffer(44);
        var v = new DataView(buffer);
        function str(offset, text) {
            for (var i = 0; i < text.length; i++) v.setUint8(offset + i, text.charCodeAt(i));
        }
        str(0, "RIFF");
        v.setUint32(4, 36 + dataBytes, true);
        str(8, "WAVE");
        str(12, "fmt ");
        v.setUint32(16, 16, true);
        v.setUint16(20, 1, true);                 // PCM
        v.setUint16(22, 1, true);                 // mono
        v.setUint32(24, SAMPLE_RATE, true);
        v.setUint32(28, BYTES_PER_SECOND, true);
        v.setUint16(32, 2, true);                 // block align
        v.setUint16(34, 16, true);                // bits per sample
        str(36, "data");
        v.setUint32(40, dataBytes, true);
        return buffer;
    }

    /** Assemble the stored chunks into a playable WAV Blob (Stage 2/3 use). */
    function buildWavBlob(recordingId) {
        var parts = [];
        var bytes = 0;
        return iterateChunks(recordingId, function (chunk) {
            parts.push(chunk.data);
            bytes += chunk.bytes;
        }).then(function () {
            return new Blob([wavHeader(bytes)].concat(parts), { type: "audio/wav" });
        });
    }

    // ------------------------------------------------------------
    // Status changes and deletion
    // ------------------------------------------------------------

    function updateRecording(recordingId, changes) {
        return enqueue(function () {
            return open().then(function (db) {
                var tx = db.transaction("recordings", "readwrite");
                var store = tx.objectStore("recordings");
                var getRequest = store.get(recordingId);
                getRequest.onsuccess = function () {
                    var record = getRequest.result;
                    if (!record) return;
                    Object.keys(changes).forEach(function (key) { record[key] = changes[key]; });
                    record.updatedAt = Date.now();
                    store.put(record);
                };
                return txDone(tx);
            });
        });
    }

    /**
     * The backend has confirmed it stored this recording. ONLY now does the
     * 72-hour retention clock start. Nothing is deleted before expiresAt.
     */
    function markVerified(recordingId, backendInfo) {
        var now = Date.now();
        if (lastStopped === recordingId) lastStopped = null;
        return updateRecording(recordingId, {
            status: "verified",
            verifiedAt: now,
            expiresAt: now + RETENTION_MS,
            backend: backendInfo || null
        });
    }

    /** Backend did not confirm storage: keep the audio, flag it for retry. */
    function markUploadFailed(recordingId, reason) {
        if (lastStopped === recordingId) lastStopped = null;
        return updateRecording(recordingId, { status: "upload_failed", failureReason: reason || null });
    }

    function deleteRecording(recordingId) {
        return enqueue(function () {
            return open().then(function (db) {
                return new Promise(function (resolve, reject) {
                    var tx = db.transaction(["chunks", "recordings"], "readwrite");
                    var range = global.IDBKeyRange.bound([recordingId, 0], [recordingId, Infinity]);
                    tx.objectStore("chunks").delete(range);
                    tx.objectStore("recordings").delete(recordingId);
                    tx.oncomplete = function () { resolve(); };
                    tx.onerror = function () { reject(tx.error); };
                    tx.onabort = function () { reject(tx.error); };
                });
            });
        });
    }

    /**
     * Delete recordings that are verified AND past their 72 hours.
     * Anything else (recording, stopped, upload_failed, interrupted) is kept.
     */
    function cleanupExpired(now) {
        now = now || Date.now();
        return listRecordings(["verified"]).then(function (records) {
            var expired = records.filter(function (r) {
                return r.expiresAt && r.expiresAt <= now;
            });
            return Promise.all(expired.map(function (r) {
                return deleteRecording(r.recordingId);
            })).then(function () {
                return expired.map(function (r) { return r.recordingId; });
            });
        });
    }

    /**
     * A record still marked "recording" that has not been written to for a
     * while belongs to a page that died mid-recording. Mark it interrupted so
     * the recovery step (Stage 2) can offer it. The age check keeps this from
     * touching a recording that another open tab is making right now.
     */
    function markInterrupted(now) {
        now = now || Date.now();
        return listRecordings(["recording"]).then(function (records) {
            var stale = records.filter(function (r) {
                return (!session || session.record.recordingId !== r.recordingId) &&
                    now - r.updatedAt > STALE_RECORDING_MS;
            });
            return Promise.all(stale.map(function (r) {
                return updateRecording(r.recordingId, { status: "interrupted" });
            })).then(function () { return stale.length; });
        });
    }

    // ------------------------------------------------------------
    // Storage monitoring
    // ------------------------------------------------------------

    function estimateStorage() {
        if (!global.navigator || !navigator.storage || !navigator.storage.estimate) {
            return Promise.resolve({ supported: false });
        }
        return navigator.storage.estimate().then(function (e) {
            var quota = e.quota || 0;
            var usage = e.usage || 0;
            return {
                supported: true,
                quota: quota,
                usage: usage,
                available: Math.max(0, quota - usage)
            };
        }).catch(function () { return { supported: false }; });
    }

    function requestPersistence() {
        if (!global.navigator || !navigator.storage || !navigator.storage.persist) {
            return Promise.resolve(false);
        }
        return navigator.storage.persisted().then(function (already) {
            return already ? true : navigator.storage.persist();
        }).catch(function () { return false; });
    }

    /**
     * Before recording: level is "ok", "low", "critical" or "unknown".
     * minutesAvailable is how much PCM16 16 kHz audio fits in what is left.
     */
    function preflight() {
        return estimateStorage().then(function (info) {
            if (!info.supported) return { level: "unknown" };
            var level = "ok";
            if (info.available < CRITICAL_STORAGE_BYTES) level = "critical";
            else if (info.available < LOW_STORAGE_BYTES) level = "low";
            info.level = level;
            info.minutesAvailable = Math.floor(info.available / BYTES_PER_SECOND / 60);
            return info;
        });
    }

    // ------------------------------------------------------------
    // Startup
    // ------------------------------------------------------------

    /**
     * Run once when Vidatha opens: ask for persistent storage, delete expired
     * verified recordings, flag interrupted ones, and report what is pending.
     */
    function init() {
        return open().then(function () {
            return requestPersistence();
        }).then(function () {
            return cleanupExpired();
        }).then(function () {
            return markInterrupted();
        }).then(function () {
            return listRecordings(["interrupted", "stopped", "upload_failed"]);
        });
    }

    global.VidathaStore = {
        SAMPLE_RATE: SAMPLE_RATE,
        RETENTION_MS: RETENTION_MS,
        setErrorHandler: function (fn) { onError = fn; },
        init: init,
        open: open,
        beginRecording: beginRecording,
        updateCurrentMeta: updateCurrentMeta,
        update: updateRecording,
        appendPcm: appendPcm,
        flushNow: flushNow,
        endRecording: endRecording,
        discardCurrent: discardCurrent,
        currentRecordingId: currentRecordingId,
        pendingVerificationId: pendingVerificationId,
        getRecording: getRecording,
        listRecordings: listRecordings,
        iterateChunks: iterateChunks,
        verifyIntegrity: verifyIntegrity,
        buildWavBlob: buildWavBlob,
        markVerified: markVerified,
        markUploadFailed: markUploadFailed,
        deleteRecording: deleteRecording,
        cleanupExpired: cleanupExpired,
        markInterrupted: markInterrupted,
        estimateStorage: estimateStorage,
        requestPersistence: requestPersistence,
        preflight: preflight
    };
})(typeof window !== "undefined" ? window : globalThis);