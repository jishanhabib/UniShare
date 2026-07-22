/**
 * UniShare — WebRTC P2P Engine (webrtc.js)
 * Manages peer connections, ICE negotiation, and DataChannel setup
 *
 * Uses multiple STUN servers for reliability.
 * For cross-network: relies on Google/Cloudflare public STUN servers.
 */

'use strict';

const WebRTCEngine = (() => {

  // ── ICE Configuration ─────────────────────────────────────────────────────
  // Multiple STUN servers for maximum connectivity
  const ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' },
      { urls: 'stun:stun4.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.relay.metered.ca:80' },
    ],
    iceCandidatePoolSize: 10,
  };

  // DataChannel options optimized for maximum throughput
  const DC_OPTIONS = {
    ordered: true,         // Maintain order for file integrity
    maxRetransmits: null,  // Unlimited retransmits (reliable)
  };

  let peerConn   = null;
  let dataChannel = null;
  let socket     = null;
  let isInitiator = false;

  // Callbacks
  let onConnected    = null;
  let onDisconnected = null;
  let onData         = null;
  let onError        = null;

  // ── Create Peer Connection ────────────────────────────────────────────────

  function createPeer() {
    if (peerConn) {
      peerConn.close();
    }

    peerConn = new RTCPeerConnection(ICE_CONFIG);

    // ICE candidate handling
    peerConn.onicecandidate = (event) => {
      if (event.candidate && socket) {
        socket.emit('signal', {
          type: 'ice-candidate',
          candidate: event.candidate
        });
      }
    };

    // Connection state changes
    peerConn.onconnectionstatechange = () => {
      const state = peerConn.connectionState;
      console.log('[WebRTC] Connection state:', state);

      if (state === 'connected') {
        if (onConnected) onConnected();
      } else if (['disconnected', 'failed', 'closed'].includes(state)) {
        if (onDisconnected) onDisconnected(state);
      }
    };

    // ICE state logging
    peerConn.oniceconnectionstatechange = () => {
      console.log('[WebRTC] ICE state:', peerConn.iceConnectionState);
    };

    return peerConn;
  }

  // ── DataChannel Setup ─────────────────────────────────────────────────────

  function setupDataChannel(dc) {
    dataChannel = dc;
    dataChannel.binaryType = 'arraybuffer';

    // Set optimal buffer threshold
    dataChannel.bufferedAmountLowThreshold = 1 * 1024 * 1024; // 1MB

    dataChannel.onopen = () => {
      console.log('[DataChannel] Opened');
      // Set max message size hint
    };

    dataChannel.onclose = () => {
      console.log('[DataChannel] Closed');
    };

    dataChannel.onerror = (err) => {
      console.error('[DataChannel] Error:', err);
      if (onError) onError(err);
    };

    dataChannel.onmessage = (event) => {
      if (onData) onData(event.data);
    };
  }

  // ── Initiate Connection (Caller / Sender role) ────────────────────────────

  async function initiate() {
    isInitiator = true;
    createPeer();

    // Create DataChannel before offer
    const dc = peerConn.createDataChannel('unishare-transfer', DC_OPTIONS);
    setupDataChannel(dc);

    // Create offer
    const offer = await peerConn.createOffer();
    await peerConn.setLocalDescription(offer);

    socket.emit('signal', { type: 'offer', sdp: offer });
    console.log('[WebRTC] Sent offer');
  }

  // ── Handle Incoming Signal ────────────────────────────────────────────────

  async function handleSignal(signal) {
    const { type } = signal;
    console.log('[WebRTC] Received signal:', type);

    if (type === 'offer') {
      isInitiator = false;
      if (!peerConn) createPeer();

      // Listen for DataChannel from initiator
      peerConn.ondatachannel = (event) => {
        console.log('[WebRTC] Received DataChannel');
        setupDataChannel(event.channel);
      };

      await peerConn.setRemoteDescription(new RTCSessionDescription(signal.sdp));

      const answer = await peerConn.createAnswer();
      await peerConn.setLocalDescription(answer);

      socket.emit('signal', { type: 'answer', sdp: answer });
      console.log('[WebRTC] Sent answer');
    }

    else if (type === 'answer') {
      if (!peerConn) return;
      await peerConn.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      console.log('[WebRTC] Set remote answer');
    }

    else if (type === 'ice-candidate') {
      if (!peerConn || !signal.candidate) return;
      try {
        await peerConn.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } catch (err) {
        console.warn('[WebRTC] ICE candidate error:', err);
      }
    }
  }

  // ── Send Data ─────────────────────────────────────────────────────────────

  function send(data) {
    if (!dataChannel || dataChannel.readyState !== 'open') {
      console.warn('[WebRTC] DataChannel not open');
      return false;
    }
    dataChannel.send(data);
    return true;
  }

  function isConnected() {
    return dataChannel && dataChannel.readyState === 'open';
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────

  function close() {
    if (dataChannel) { dataChannel.close(); dataChannel = null; }
    if (peerConn)    { peerConn.close();    peerConn = null; }
    isInitiator = false;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  return {
    initiate,
    handleSignal,
    send,
    isConnected,
    close,
    setSocket(s)          { socket = s; },
    getDataChannel()      { return dataChannel; },
    setOnConnected(cb)    { onConnected = cb; },
    setOnDisconnected(cb) { onDisconnected = cb; },
    setOnData(cb)         { onData = cb; },
    setOnError(cb)        { onError = cb; },
  };

})();

window.WebRTCEngine = WebRTCEngine;
