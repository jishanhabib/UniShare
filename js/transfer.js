/**
 * UniShare — Transfer Engine (transfer.js)
 * Handles file chunking, progress tracking, speed measurement, and download
 *
 * Transfer protocol:
 *   1. Sender sends JSON metadata message:  { type:'meta', name, size, fileId, mimeType }
 *   2. Sender sends binary chunks:          ArrayBuffer chunks (CHUNK_SIZE bytes each)
 *   3. Sender sends JSON done message:      { type:'done', fileId }
 *   4. Receiver reassembles and triggers download
 */

'use strict';

// ── Configuration ─────────────────────────────────────────────────────────────
const CHUNK_SIZE        = 256 * 1024;  // 256 KB chunks — maximum throughput
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4MB buffer threshold (throttle sends)
const SPEED_SAMPLE_MS   = 500;          // Speed sample interval

// ── State ─────────────────────────────────────────────────────────────────────
const TransferEngine = (() => {

  // Active sends: fileId -> { file, offset, startTime, bytesSent, resolve, reject }
  const activeSends = new Map();

  // Active receives: fileId -> { name, size, mimeType, chunks[], received, startTime }
  const activeReceives = new Map();

  // Speed tracking (aggregate across all transfers)
  let totalBytesSent     = 0;
  let totalBytesReceived = 0;
  let lastSpeedSample    = Date.now();
  let lastByteCount      = 0;
  let currentSpeedBps    = 0;

  // Callbacks set by room.js
  let onProgress   = null;  // (fileId, pct, speedMBs, etaSec, direction) => {}
  let onComplete   = null;  // (fileId, direction, blob, name) => {}
  let onSpeedUpdate = null; // (speedMBs, totalMB, etaSec) => {}

  // Speed sampling interval
  let speedInterval = null;

  // ── Helpers ────────────────────────────────────────────────────────────────

  function generateId() {
    return Math.random().toString(36).slice(2, 11) + Date.now().toString(36);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds > 3600) return '—';
    if (seconds < 60) return `${Math.ceil(seconds)}s`;
    return `${Math.floor(seconds / 60)}m ${Math.ceil(seconds % 60)}s`;
  }

  function getFileIcon(mimeType = '', name = '') {
    const ext = name.split('.').pop().toLowerCase();
    if (mimeType.startsWith('image/')) return '🖼️';
    if (mimeType.startsWith('video/')) return '🎬';
    if (mimeType.startsWith('audio/')) return '🎵';
    if (mimeType.includes('pdf')) return '📄';
    if (['zip','rar','7z','tar','gz'].includes(ext)) return '🗜️';
    if (['doc','docx','txt','odt'].includes(ext)) return '📝';
    if (['xls','xlsx','csv'].includes(ext)) return '📊';
    if (['ppt','pptx'].includes(ext)) return '📊';
    if (['js','ts','py','java','cpp','html','css','json'].includes(ext)) return '💻';
    if (['apk','exe','dmg'].includes(ext)) return '⚙️';
    return '📦';
  }

  // ── Speed Meter ────────────────────────────────────────────────────────────

  function startSpeedMeter() {
    if (speedInterval) return;
    lastSpeedSample = Date.now();
    lastByteCount   = totalBytesSent + totalBytesReceived;

    speedInterval = setInterval(() => {
      const now       = Date.now();
      const elapsed   = (now - lastSpeedSample) / 1000;
      const current   = totalBytesSent + totalBytesReceived;
      const delta     = current - lastByteCount;

      currentSpeedBps = delta / elapsed;
      lastSpeedSample  = now;
      lastByteCount    = current;

      const speedMBs = currentSpeedBps / (1024 * 1024);
      const totalMB  = current / (1024 * 1024);

      // Calculate aggregate ETA
      let totalRemaining = 0;
      activeSends.forEach(s => { totalRemaining += s.file.size - s.offset; });
      activeReceives.forEach(r => { totalRemaining += r.size - r.received; });
      const etaSec = currentSpeedBps > 0 ? totalRemaining / currentSpeedBps : Infinity;

      if (onSpeedUpdate) onSpeedUpdate(speedMBs, totalMB, etaSec);
    }, SPEED_SAMPLE_MS);
  }

  function stopSpeedMeter() {
    if (!activeSends.size && !activeReceives.size) {
      clearInterval(speedInterval);
      speedInterval = null;
      currentSpeedBps = 0;
    }
  }

  // ── Send File ──────────────────────────────────────────────────────────────

  async function sendFile(dataChannel, file) {
    return new Promise((resolve, reject) => {
      const fileId = generateId();
      const startTime = Date.now();

      const sendState = { file, offset: 0, startTime, bytesSent: 0, resolve, reject };
      activeSends.set(fileId, sendState);
      startSpeedMeter();

      // Send metadata first
      const meta = {
        type: 'meta',
        fileId,
        name:     file.name,
        size:     file.size,
        mimeType: file.type || 'application/octet-stream',
        icon:     getFileIcon(file.type, file.name)
      };
      dataChannel.send(JSON.stringify(meta));

      // Notify UI
      if (onProgress) onProgress(fileId, 0, 0, Infinity, 'send', file.name, file.size, getFileIcon(file.type, file.name));

      // Pump chunks
      pumpChunks(dataChannel, fileId);
    });
  }

  function pumpChunks(dataChannel, fileId) {
    const state = activeSends.get(fileId);
    if (!state) return;
    const { file } = state;

    // Throttle if buffer is full
    if (dataChannel.bufferedAmount > MAX_BUFFERED_AMOUNT) {
      dataChannel.addEventListener('bufferedamountlow', () => pumpChunks(dataChannel, fileId), { once: true });
      dataChannel.bufferedAmountLowThreshold = MAX_BUFFERED_AMOUNT / 2;
      return;
    }

    if (state.offset >= file.size) {
      // Done sending this file
      dataChannel.send(JSON.stringify({ type: 'done', fileId }));
      totalBytesSent += file.size;
      activeSends.delete(fileId);
      stopSpeedMeter();
      if (onProgress) onProgress(fileId, 100, currentSpeedBps / (1024*1024), 0, 'send', file.name, file.size);
      if (onComplete) onComplete(fileId, 'send', null, file.name);
      state.resolve(fileId);
      return;
    }

    const chunk = file.slice(state.offset, state.offset + CHUNK_SIZE);
    state.offset += CHUNK_SIZE;
    state.bytesSent = state.offset;

    const reader = new FileReader();
    reader.onload = (e) => {
      if (!activeSends.has(fileId)) return; // cancelled

      try {
        dataChannel.send(e.target.result);
      } catch (err) {
        console.error('DataChannel send error:', err);
      }

      // Update progress
      const pct = Math.min(100, (state.bytesSent / file.size) * 100);
      const speedMBs = currentSpeedBps / (1024 * 1024);
      const remaining = file.size - state.bytesSent;
      const etaSec = currentSpeedBps > 0 ? remaining / currentSpeedBps : Infinity;
      if (onProgress) onProgress(fileId, pct, speedMBs, etaSec, 'send', file.name, file.size);

      // Schedule next chunk (async to not block UI)
      requestAnimationFrame(() => pumpChunks(dataChannel, fileId));
    };

    reader.readAsArrayBuffer(chunk);
  }

  // ── Receive Data ───────────────────────────────────────────────────────────

  function handleReceivedData(data) {
    // If string → it's a control message (meta or done)
    if (typeof data === 'string') {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }

      if (msg.type === 'meta') {
        // Start a new receive
        const recvState = {
          name:      msg.name,
          size:      msg.size,
          mimeType:  msg.mimeType,
          icon:      msg.icon || getFileIcon(msg.mimeType, msg.name),
          chunks:    [],
          received:  0,
          startTime: Date.now()
        };
        activeReceives.set(msg.fileId, recvState);
        startSpeedMeter();
        if (onProgress) onProgress(msg.fileId, 0, 0, Infinity, 'receive', msg.name, msg.size, recvState.icon);
      }

      else if (msg.type === 'done') {
        const recvState = activeReceives.get(msg.fileId);
        if (!recvState) return;

        // Assemble blob
        const blob = new Blob(recvState.chunks, { type: recvState.mimeType });
        totalBytesReceived += recvState.size;
        activeReceives.delete(msg.fileId);
        stopSpeedMeter();

        if (onProgress) onProgress(msg.fileId, 100, 0, 0, 'receive', recvState.name, recvState.size);
        if (onComplete) onComplete(msg.fileId, 'receive', blob, recvState.name);
      }
    }
    // Binary → file chunk
    else if (data instanceof ArrayBuffer) {
      // Find the currently-receiving file (most recent incomplete)
      for (const [fileId, state] of activeReceives) {
        if (state.received < state.size) {
          state.chunks.push(data);
          state.received += data.byteLength;
          totalBytesReceived += data.byteLength;

          const pct = Math.min(100, (state.received / state.size) * 100);
          const speedMBs = currentSpeedBps / (1024 * 1024);
          const remaining = state.size - state.received;
          const etaSec = currentSpeedBps > 0 ? remaining / currentSpeedBps : Infinity;
          if (onProgress) onProgress(fileId, pct, speedMBs, etaSec, 'receive', state.name, state.size);
          break;
        }
      }
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  return {
    sendFile,
    handleReceivedData,
    formatBytes,
    formatEta,
    getFileIcon,
    setOnProgress(cb)    { onProgress = cb; },
    setOnComplete(cb)    { onComplete = cb; },
    setOnSpeedUpdate(cb) { onSpeedUpdate = cb; },
    reset() {
      activeSends.clear();
      activeReceives.clear();
      clearInterval(speedInterval);
      speedInterval = null;
      totalBytesSent = totalBytesReceived = 0;
      currentSpeedBps = 0;
    }
  };

})();

// Export globally
window.TransferEngine = TransferEngine;
