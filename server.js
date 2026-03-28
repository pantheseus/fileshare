const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e8 // 100 MB max signaling message
});

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

// Fallback to index.html for SPA-style routes (except API)
app.get('/api/ip', (req, res) => {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  let localIp = 'localhost';
  
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      // Skip over non-IPv4 and internal (i.e. 127.0.0.1) addresses
      if (net.family === 'IPv4' && !net.internal) {
        localIp = net.address;
        break;
      }
    }
    if (localIp !== 'localhost') break;
  }
  res.json({ ip: localIp, port: process.env.PORT || 3000 });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Active rooms: Map<roomCode, { sockets: Set<socketId>, hostId: string }>
const rooms = new Map();

// Generate a random 6-character routing code
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

io.on('connection', (socket) => {
  console.log(`[+] Connected: ${socket.id}`);

  // ── CREATE ROOM ────────────────────────────────────────────────────────────
  socket.on('create-room', (requestedCode, callback) => {
    let code;
    let cb = callback;

    // Handle case where app.js calls emit('create-room', callback)
    if (typeof requestedCode === 'function') {
      cb = requestedCode;
      requestedCode = null;
    }
    
    if (requestedCode && typeof requestedCode === 'string' && requestedCode.length === 6) {
      code = requestedCode;
      // If room already exists, we just take over as host (useful for page refresh)
    } else {
      // Ensure uniqueness
      do { code = generateCode(); } while (rooms.has(code));
    }

    rooms.set(code, { sockets: new Set([socket.id]), hostId: socket.id });
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = 'sender';

    console.log(`[Room] Created/Rejoined: ${code} by ${socket.id}`);
    if (typeof cb === 'function') cb({ success: true, code });
  });

  // ── JOIN ROOM ──────────────────────────────────────────────────────────────
  socket.on('join-room', (code, callback) => {
    const room = rooms.get(code);

    if (!room) {
      if (typeof callback === 'function') callback({ success: false, error: 'Room not found' });
      return;
    }
    if (room.sockets.size >= 2) {
      if (typeof callback === 'function') callback({ success: false, error: 'Room is full' });
      return;
    }

    room.sockets.add(socket.id);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = 'receiver';

    console.log(`[Room] Joined: ${code} by ${socket.id}`);

    // Notify the host that a peer has connected
    socket.to(code).emit('peer-joined', { peerId: socket.id });

    if (typeof callback === 'function') callback({ success: true, code, hostId: room.hostId });
  });

  // ── WebSocket FILE RELAY ───────────────────────────────────────────────────
  // We use Socket.io instead of WebRTC because local network NATs often block WebRTC UDP
  
  socket.on('file-meta', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.to(code).emit('file-meta', data);
  });

  socket.on('file-chunk', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.to(code).emit('file-chunk', data);
  });

  socket.on('chunk-ack', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.to(code).emit('chunk-ack', data);
  });

  socket.on('transfer-complete', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.to(code).emit('transfer-complete', data);
  });

  // ── DISCONNECT ─────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    if (code && rooms.has(code)) {
      const room = rooms.get(code);
      room.sockets.delete(socket.id);

      if (room.sockets.size === 0) {
        rooms.delete(code);
        console.log(`[Room] Deleted: ${code} (empty)`);
      } else {
        // Notify remaining peer
        socket.to(code).emit('peer-left');
        console.log(`[Room] Peer left: ${code}`);
      }
    }
    console.log(`[-] Disconnected: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 FileShare server running!`);
  console.log(`   Local:   http://localhost:${PORT}`);
  console.log(`   Network: http://<your-local-ip>:${PORT}`);
  console.log(`\n   Run 'ipconfig' to find your local IP address.`);
  console.log(`   Open that IP on your mobile to start sharing!\n`);
});
