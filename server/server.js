const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const cors = require('cors');

const app = express();
app.use(cors());

// Serve static frontend files — works from both /server/ and root
const staticRoot = path.existsSync
  ? (require('fs').existsSync(path.join(__dirname, '..', 'index.html'))
      ? path.join(__dirname, '..')
      : __dirname)
  : path.join(__dirname, '..');
app.use(express.static(staticRoot));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e6, // 1MB for signaling messages only
  pingTimeout: 60000,
  pingInterval: 25000,
});

const rooms = new Map(); // roomCode -> Set of socket IDs

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

io.on('connection', (socket) => {
  console.log(`[+] Connected: ${socket.id}`);
  let currentRoom = null;

  // Create a new room
  socket.on('create-room', (callback) => {
    let code;
    do { code = generateRoomCode(); } while (rooms.has(code));
    
    rooms.set(code, new Set([socket.id]));
    currentRoom = code;
    socket.join(code);
    
    console.log(`[Room] Created: ${code} by ${socket.id}`);
    if (typeof callback === 'function') callback({ success: true, code });
  });

  // Join an existing room
  socket.on('join-room', (code, callback) => {
    code = code.toUpperCase().trim();
    if (!rooms.has(code)) {
      if (typeof callback === 'function') callback({ success: false, error: 'Room not found. Check the code and try again.' });
      return;
    }

    const room = rooms.get(code);
    if (room.size >= 2) {
      if (typeof callback === 'function') callback({ success: false, error: 'Room is full (max 2 peers).' });
      return;
    }

    room.add(socket.id);
    currentRoom = code;
    socket.join(code);

    console.log(`[Room] ${socket.id} joined ${code}`);
    
    // Notify the other peer
    socket.to(code).emit('peer-joined', { peerId: socket.id });
    if (typeof callback === 'function') callback({ success: true, code });
  });

  // WebRTC Signaling relay — only metadata/SDP, never file data
  socket.on('signal', (data) => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('signal', { ...data, from: socket.id });
  });

  // Relay ready state
  socket.on('peer-ready', () => {
    if (!currentRoom) return;
    socket.to(currentRoom).emit('peer-ready', { peerId: socket.id });
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    console.log(`[-] Disconnected: ${socket.id}`);
    if (currentRoom && rooms.has(currentRoom)) {
      const room = rooms.get(currentRoom);
      room.delete(socket.id);
      if (room.size === 0) {
        rooms.delete(currentRoom);
        console.log(`[Room] Deleted empty room: ${currentRoom}`);
      } else {
        socket.to(currentRoom).emit('peer-disconnected', { peerId: socket.id });
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚀 UniShare Signaling Server running at:`);
  console.log(`   http://localhost:${PORT}`);
  console.log(`   LAN: http://<your-ip>:${PORT}`);
  console.log('\nReady for P2P connections...\n');
});
