/**
 * UniShare — Room UI Manager (room.js)
 * Orchestrates Socket.IO signaling, WebRTC engine, transfer engine, and DOM updates
 */

'use strict';

// ── DOM Elements ──────────────────────────────────────────────────────────────
const $  = (id) => document.getElementById(id);
const roomCodeEl      = $('room-code');
const statusEl        = $('connection-status');
const statusTextEl    = $('status-text');
const dropZone        = $('drop-zone');
const waitingOverlay  = $('waiting-overlay');
const fileInput       = $('file-input');
const browseLink      = $('browse-link');
const joinInput       = $('join-input');
const joinBtn         = $('join-btn');
const copyCodeBtn     = $('copy-code-btn');
const newRoomBtn      = $('new-room-btn');
const qrCanvas        = $('qr-canvas');
const queueList       = $('queue-list');
const queueCount      = $('queue-count');
const emptyState      = $('empty-state');
const speedMeter      = $('speed-meter');
const speedValueEl    = $('speed-value');
const transferredEl   = $('transferred-value');
const etaValueEl      = $('eta-value');

// ── State ─────────────────────────────────────────────────────────────────────
let socket         = null;
let currentRoomCode = null;
let peerConnected   = false;
let transferCount   = 0;
const transferItems = new Map(); // fileId -> DOM element

// ── Toast ─────────────────────────────────────────────────────────────────────
function showToast(message, type = 'info', duration = 4000) {
  const container = $('toast-container');
  if (!container) return;
  const icons = { success: '✅', error: '❌', info: 'ℹ️', warning: '⚠️' };
  const toast = document.createElement('div');
  toast.className = `toast toast--${type}`;
  toast.setAttribute('role', 'alert');
  toast.innerHTML = `<span class="toast-icon" aria-hidden="true">${icons[type] || '💬'}</span><span>${message}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('toast--exit');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  }, duration);
}

// ── Status Helper ─────────────────────────────────────────────────────────────
function setStatus(state, text) {
  statusEl.className = `room-nav__status status--${state}`;
  statusTextEl.textContent = text;
}

// ── Connection State ──────────────────────────────────────────────────────────
function onPeerConnected() {
  peerConnected = true;
  setStatus('connected', 'Peer connected ✓');
  waitingOverlay.classList.add('hidden');
  showToast('🟢 Peer connected! Drop files to start transferring.', 'success');
  dropZone.setAttribute('aria-disabled', 'false');
}

function onPeerDisconnected(reason) {
  peerConnected = false;
  setStatus('waiting', 'Peer disconnected');
  waitingOverlay.classList.remove('hidden');
  showToast('🔴 Peer disconnected. Share the room code to reconnect.', 'warning');
  WebRTCEngine.close();
}

// ── QR Code ───────────────────────────────────────────────────────────────────
function generateQR(roomCode) {
  // Use current page origin — if opened via LAN IP, QR will encode LAN URL
  // so phone camera scan will correctly connect to this server
  const origin = window.location.origin;
  const url = `${origin}/room.html?join=${roomCode}`;

  if (typeof QRCode === 'undefined') {
    // Retry once QRCode.js might be loading
    setTimeout(() => generateQR(roomCode), 500);
    return;
  }

  QRCode.toCanvas(qrCanvas, url, {
    width: 160,
    margin: 1,
    color: { dark: '#0d0621', light: '#ffffff' },
    errorCorrectionLevel: 'M'
  }, (err) => {
    if (err) console.warn('[QR] Error:', err);
    else console.log('[QR] Generated for:', url);
  });
}

// ── Room Creation ─────────────────────────────────────────────────────────────
function createRoom() {
  setStatus('connecting', 'Creating room…');

  socket.emit('create-room', (res) => {
    if (!res.success) {
      showToast('Failed to create room. Retrying…', 'error');
      setTimeout(createRoom, 2000);
      return;
    }

    currentRoomCode = res.code;
    roomCodeEl.textContent = res.code;
    setStatus('waiting', 'Waiting for peer…');
    generateQR(res.code);
    showToast(`Room created: ${res.code}`, 'info');
  });
}

// ── Join a Room ───────────────────────────────────────────────────────────────
function joinRoom(code) {
  if (!code || code.length < 6) {
    showToast('Please enter a valid 6-character room code.', 'warning');
    return;
  }

  code = code.toUpperCase().trim();
  setStatus('connecting', `Joining ${code}…`);
  joinBtn.disabled = true;
  joinBtn.textContent = 'Connecting…';

  socket.emit('join-room', code, (res) => {
    joinBtn.disabled = false;
    joinBtn.innerHTML = '<span aria-hidden="true">🚀</span> Join Room';

    if (!res.success) {
      showToast(`❌ ${res.error}`, 'error');
      setStatus('waiting', 'Waiting for peer…');
      return;
    }

    currentRoomCode = code;
    roomCodeEl.textContent = code;
    setStatus('waiting', 'Joined! Connecting P2P…');
    generateQR(code);
    showToast(`Joined room ${code}! Establishing P2P…`, 'info');

    // Joiner is the initiator of WebRTC
    WebRTCEngine.initiate().catch(err => {
      showToast('Failed to establish P2P connection.', 'error');
      console.error('[Room] WebRTC initiate error:', err);
    });
  });
}

// ── Transfer Queue UI ─────────────────────────────────────────────────────────

function createTransferItem(fileId, name, size, direction, icon) {
  emptyState.style.display = 'none';
  transferCount++;
  queueCount.textContent = transferCount;

  const item = document.createElement('div');
  item.className = `transfer-item item--${direction === 'send' ? 'sending' : 'receiving'}`;
  item.id = `transfer-${fileId}`;
  item.setAttribute('role', 'listitem');

  const formattedSize = TransferEngine.formatBytes(size);
  const dirLabel = direction === 'send' ? 'Sending' : 'Receiving';
  const dirClass = direction === 'send' ? 'dir--send' : 'dir--recv';

  item.innerHTML = `
    <div class="transfer-item__header">
      <div class="transfer-item__type-icon" aria-hidden="true">${icon || '📦'}</div>
      <div class="transfer-item__info">
        <div class="transfer-item__name" title="${name}">${name}</div>
        <div class="transfer-item__meta">
          <span class="transfer-item__size">${formattedSize}</span>
          <span class="transfer-item__direction ${dirClass}" aria-label="${dirLabel}">${dirLabel}</span>
        </div>
      </div>
      <div class="transfer-item__status-icon" id="status-icon-${fileId}" aria-hidden="true">⏳</div>
    </div>
    <div class="progress-wrapper">
      <div class="progress-bar-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Transfer progress for ${name}">
        <div class="progress-bar-fill" id="bar-${fileId}" style="width:0%"></div>
      </div>
      <div class="progress-stats">
        <span class="progress-pct" id="pct-${fileId}">0%</span>
        <span class="progress-speed" id="speed-${fileId}">Connecting…</span>
        <span class="progress-eta" id="eta-${fileId}">—</span>
      </div>
    </div>
    <button class="btn-download" id="dl-${fileId}" style="display:none" aria-label="Download ${name}">
      ⬇️ Download ${name}
    </button>
  `;

  queueList.appendChild(item);
  transferItems.set(fileId, item);
  return item;
}

function updateTransferItem(fileId, pct, speedMBs, etaSec) {
  const bar    = $(`bar-${fileId}`);
  const pctEl  = $(`pct-${fileId}`);
  const spEl   = $(`speed-${fileId}`);
  const etaEl  = $(`eta-${fileId}`);
  const track  = bar?.parentElement;

  if (!bar) return;

  const roundPct = Math.min(100, Math.round(pct));
  bar.style.width = `${roundPct}%`;
  if (track) track.setAttribute('aria-valuenow', roundPct);
  if (pctEl) pctEl.textContent = `${roundPct}%`;
  if (spEl)  spEl.textContent  = speedMBs > 0.01 ? `${speedMBs.toFixed(2)} MB/s` : 'Starting…';
  if (etaEl) etaEl.textContent = TransferEngine.formatEta(etaSec);
}

function completeTransferItem(fileId, direction, blob, name) {
  const item     = transferItems.get(fileId);
  const statusIc = $(`status-icon-${fileId}`);
  const spEl     = $(`speed-${fileId}`);
  const etaEl    = $(`eta-${fileId}`);

  if (item) {
    item.classList.remove('item--sending', 'item--receiving');
    item.classList.add('item--done');
  }

  if (statusIc) statusIc.textContent = '✅';
  if (spEl)     spEl.textContent  = 'Complete!';
  if (etaEl)    etaEl.textContent = '—';

  // Auto-download received files
  if (direction === 'receive' && blob) {
    const url = URL.createObjectURL(blob);

    // Auto-trigger download
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();

    // Also show download button for re-download
    const dlBtn = $(`dl-${fileId}`);
    if (dlBtn) {
      dlBtn.style.display = 'flex';
      dlBtn.onclick = () => {
        const a2 = document.createElement('a');
        a2.href = url;
        a2.download = name;
        a2.click();
      };
    }

    showToast(`✅ Received "${name}" — download started!`, 'success', 5000);
  } else {
    showToast(`✅ Sent "${name}" successfully!`, 'success', 4000);
  }
}

// ── Global Speed Meter UI ─────────────────────────────────────────────────────

function updateGlobalSpeed(speedMBs, totalMB, etaSec) {
  if (speedMBs > 0 || totalMB > 0) {
    speedMeter.style.display = 'flex';
    speedValueEl.textContent    = speedMBs > 0.01 ? `${speedMBs.toFixed(2)} MB/s` : '0 MB/s';
    transferredEl.textContent   = `${totalMB.toFixed(2)} MB`;
    etaValueEl.textContent      = TransferEngine.formatEta(etaSec);
  }
}

// ── File Sending ──────────────────────────────────────────────────────────────

async function sendFiles(files) {
  if (!peerConnected) {
    showToast('Connect a peer first before sending files.', 'warning');
    return;
  }

  const dc = WebRTCEngine.getDataChannel();
  if (!dc || dc.readyState !== 'open') {
    showToast('Connection not ready. Please wait…', 'warning');
    return;
  }

  for (const file of files) {
    try {
      await TransferEngine.sendFile(dc, file);
    } catch (err) {
      showToast(`Failed to send "${file.name}": ${err.message}`, 'error');
      console.error('[Room] Send error:', err);
    }
  }
}

// ── Drop Zone Setup ───────────────────────────────────────────────────────────

function setupDropZone() {
  // Drag events
  ['dragenter', 'dragover'].forEach(ev => {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      if (!peerConnected) return;
      dropZone.classList.add('drag-over');
    });
  });

  ['dragleave', 'dragend'].forEach(ev => {
    dropZone.addEventListener(ev, () => dropZone.classList.remove('drag-over'));
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (!peerConnected) {
      showToast('Connect a peer first!', 'warning');
      return;
    }
    const files = [...e.dataTransfer.files];
    if (files.length) sendFiles(files);
  });

  // Click to browse
  dropZone.addEventListener('click', (e) => {
    if (!peerConnected) {
      showToast('Connect a peer first!', 'warning');
      return;
    }
    fileInput.click();
  });

  browseLink.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!peerConnected) {
      showToast('Connect a peer first!', 'warning');
      return;
    }
    fileInput.click();
  });

  browseLink.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      sendFiles([...fileInput.files]);
      fileInput.value = '';
    }
  });

  // Clipboard paste (Ctrl+V)
  document.addEventListener('paste', (e) => {
    if (!peerConnected) return;
    const items = [...e.clipboardData.items];
    const files = items.filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
    if (files.length) sendFiles(files);
  });
}

// ── Copy Code ─────────────────────────────────────────────────────────────────
copyCodeBtn.addEventListener('click', () => {
  if (!currentRoomCode) return;
  navigator.clipboard.writeText(currentRoomCode)
    .then(() => showToast('Room code copied!', 'success'))
    .catch(() => showToast('Copy failed — try manual copy.', 'error'));
});

// ── Join Button ───────────────────────────────────────────────────────────────
joinBtn.addEventListener('click', () => joinRoom(joinInput.value));
joinInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinRoom(joinInput.value);
});
joinInput.addEventListener('input', () => {
  joinInput.value = joinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
});

// ── New Room ──────────────────────────────────────────────────────────────────
newRoomBtn.addEventListener('click', () => {
  WebRTCEngine.close();
  TransferEngine.reset();
  peerConnected = false;
  transferItems.clear();
  transferCount = 0;
  queueCount.textContent = '0';
  queueList.innerHTML = '';
  emptyState.style.display = '';
  queueList.appendChild(emptyState);
  waitingOverlay.classList.remove('hidden');
  speedMeter.style.display = 'none';
  joinInput.value = '';
  setStatus('waiting', 'Waiting for peer…');
  createRoom();
});

// ── Socket.IO Setup ───────────────────────────────────────────────────────────

function initSocket() {
  socket = io({
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  socket.on('connect', () => {
    console.log('[Socket] Connected:', socket.id);
    WebRTCEngine.setSocket(socket);

    // Check for join code in URL
    const params = new URLSearchParams(window.location.search);
    const joinCode = params.get('join');

    if (joinCode) {
      joinInput.value = joinCode;
      joinRoom(joinCode);
    } else {
      createRoom();
    }
  });

  socket.on('disconnect', (reason) => {
    console.log('[Socket] Disconnected:', reason);
    setStatus('error', 'Server disconnected. Reconnecting…');
    showToast('Lost connection to server. Reconnecting…', 'warning');
  });

  socket.on('reconnect', () => {
    console.log('[Socket] Reconnected');
    showToast('Reconnected to server!', 'success');
    createRoom();
  });

  // Peer joined → we are the host, wait for WebRTC offer from joiner
  socket.on('peer-joined', ({ peerId }) => {
    console.log('[Socket] Peer joined:', peerId);
    setStatus('connecting', 'Peer found! Establishing P2P…');
    showToast('🔗 Peer joining! Establishing direct connection…', 'info');
    // Host waits for offer (joiner initiates)
  });

  socket.on('peer-disconnected', ({ peerId }) => {
    console.log('[Socket] Peer disconnected:', peerId);
    onPeerDisconnected('peer left');
  });

  socket.on('signal', async (signal) => {
    try {
      await WebRTCEngine.handleSignal(signal);
    } catch (err) {
      console.error('[Socket] Signal handling error:', err);
    }
  });
}

// ── WebRTC Callbacks ──────────────────────────────────────────────────────────

WebRTCEngine.setOnConnected(onPeerConnected);
WebRTCEngine.setOnDisconnected(onPeerDisconnected);

WebRTCEngine.setOnData((data) => {
  TransferEngine.handleReceivedData(data);
});

WebRTCEngine.setOnError((err) => {
  console.error('[WebRTC] Error:', err);
  showToast('Connection error. Try reconnecting.', 'error');
});

// ── Transfer Callbacks ────────────────────────────────────────────────────────

TransferEngine.setOnProgress((fileId, pct, speedMBs, etaSec, direction, name, size, icon) => {
  if (!transferItems.has(fileId)) {
    createTransferItem(fileId, name, size, direction, icon);
  }
  updateTransferItem(fileId, pct, speedMBs, etaSec);
});

TransferEngine.setOnComplete((fileId, direction, blob, name) => {
  completeTransferItem(fileId, direction, blob, name);
});

TransferEngine.setOnSpeedUpdate(updateGlobalSpeed);

// ── URL Mode ──────────────────────────────────────────────────────────────────
// (Handled in socket.on('connect') above)

// ── Setup ─────────────────────────────────────────────────────────────────────
setupDropZone();
initSocket();
