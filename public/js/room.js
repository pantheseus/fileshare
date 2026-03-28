/* ============================================================
   room.js — Secure WebSocket File Transfer (Client-Server-Client)
   AES-256 E2EE using CryptoJS
   ============================================================ */

// ── URL params ─────────────────────────────────────────────
const params    = new URLSearchParams(window.location.search);
const ROOM_CODE = (params.get('code') || '').toUpperCase();
const MY_ROLE   = params.get('role') || 'sender'; // 'sender' | 'receiver'
const SECRET_KEY = window.location.hash.substring(1).toUpperCase();

if (!ROOM_CODE || ROOM_CODE.length !== 6 || !SECRET_KEY || SECRET_KEY.length !== 8) { window.location.href = '/'; }

const FULL_CODE = `${ROOM_CODE}-${SECRET_KEY}`;

// ── Config ─────────────────────────────────────────────────
const CHUNK_SIZE = 1024 * 1024; // 1 MB slice for massive throughput
const MAX_IN_FLIGHT = 4; // Allow 4 chunks (4MB) to fly simultaneously (pipelining)

// ── State ──────────────────────────────────────────────────
let socket;
let pendingFiles  = [];
let isSending     = false;
let currentProgressId = null; 
let currentAckCallback = null;

// Receiver state
let activeTransfers = new Map(); // fileId -> { meta, chunks, received, startTime }
let receivedFiles = [];

// ── Crypto Helpers ─────────────────────────────────────────
function encryptChunk(arrayBuffer) {
  // ArrayBuffer -> CryptoJS WordArray
  const wordArr = CryptoJS.lib.WordArray.create(arrayBuffer);
  // Encrypt
  return CryptoJS.AES.encrypt(wordArr, SECRET_KEY).toString(); // returns Base64
}

function decryptChunk(base64Ciphertext) {
  const decrypted = CryptoJS.AES.decrypt(base64Ciphertext, SECRET_KEY);
  
  // Convert WordArray -> ArrayBuffer
  const words = decrypted.words;
  const sigBytes = decrypted.sigBytes;
  const u8 = new Uint8Array(sigBytes);
  for (let i = 0; i < sigBytes; i++) {
    u8[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
  }
  return u8.buffer;
}

// ── Helpers ────────────────────────────────────────────────
function generateId() { return Math.random().toString(36).substring(2, 10); }

function fmtBytes(b) {
  if (b < 1024)        return b + ' B';
  if (b < 1024 ** 2)   return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 ** 3)   return (b / 1024 ** 2).toFixed(2) + ' MB';
  return (b / 1024 ** 3).toFixed(2) + ' GB';
}
function fmtSpeed(bps) { return fmtBytes(bps) + '/s'; }

function getFileIcon(type, name) {
  const ext = (name || '').split('.').pop().toLowerCase();
  if (/^image\//.test(type) || /jpg|jpeg|png|gif|webp|svg|bmp|heic/.test(ext)) return ['📷', 'img'];
  if (/^video\//.test(type) || /mp4|mkv|avi|mov|webm|flv|m4v/.test(ext))      return ['🎬', 'vid'];
  if (/^audio\//.test(type) || /mp3|wav|aac|flac|ogg|m4a/.test(ext))          return ['🎵', 'aud'];
  if (/pdf/.test(ext) || /doc|docx|xls|xlsx|ppt|pptx|txt|csv/.test(ext))      return ['📄', 'doc'];
  if (/zip|rar|7z|tar|gz|bz2/.test(ext))                                        return ['📦', 'arc'];
  return ['📁', 'def'];
}

function showToast(msg, type = 'info', duration = 4000) {
  const icons = { info: 'ℹ️', success: '✅', error: '❌', warning: '⚠️' };
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${icons[type] || 'ℹ️'}</span><span>${msg}</span>`;
  document.getElementById('toastContainer').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 350); }, duration);
}

function setConnStatus(state) {
  const dot   = document.getElementById('connDot');
  const label = document.getElementById('connLabel');
  if (dot)   dot.className   = 'conn-dot ' + state;
  if (label) label.textContent = { connecting: 'Connecting…', connected: 'Connected ✓', offline: 'Disconnected' }[state] || state;
}

function copyCode() {
  navigator.clipboard.writeText(FULL_CODE)
    .then(() => showToast('Room code copied!', 'success', 2000))
    .catch(() => showToast('Code: ' + FULL_CODE, 'info'));
}

function escHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── UI init ────────────────────────────────────────────────
async function initUI() {
  document.getElementById('roomCodeDisplay').textContent = FULL_CODE;

  if (MY_ROLE === 'sender') {
    document.getElementById('roleBadge').textContent  = '📤 Sender';
    document.getElementById('roleBadge').className    = 'badge badge-purple';
    
    // QR Code
    if (typeof QRCode !== 'undefined') {
      try {
        const res = await fetch('/api/ip');
        const data = await res.json();
        const origin = data.ip ? `http://${data.ip}:${data.port}` : location.origin;
        const joinUrl = `${origin}/?join=${ROOM_CODE}#${SECRET_KEY}`;
        new QRCode(document.getElementById('qrcode'), {
          text: joinUrl, width: 200, height: 200,
          colorDark: '#7c3aed', colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.H
        });
      } catch (err) {
        const joinUrl = `${location.origin}/?join=${ROOM_CODE}#${SECRET_KEY}`;
        new QRCode(document.getElementById('qrcode'), {
          text: joinUrl, width: 200, height: 200, colorDark: '#7c3aed', colorLight: '#ffffff'
        });
      }
    }
  } else {
    document.getElementById('roleBadge').textContent = '📥 Receiver';
    document.getElementById('roleBadge').className   = 'badge badge-blue';
    document.getElementById('senderPanel').classList.add('hidden');
    document.getElementById('receiverPanel').classList.remove('hidden');
    document.getElementById('qrCard').classList.add('hidden');
  }
}

// ── Drag & Drop ────────────────────────────────────────────
function initDropZone() {
  const zone  = document.getElementById('dropZone');
  const input = document.getElementById('fileInput');
  if (!zone) return;

  zone.addEventListener('click',  () => input.click());
  input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; });

  ['dragover', 'dragenter'].forEach(ev => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); }));
  ['dragleave', 'dragend'].forEach(ev => zone.addEventListener(ev, () => zone.classList.remove('dragover')));
  zone.addEventListener('drop', (e) => {
    e.preventDefault(); zone.classList.remove('dragover');
    addFiles([...e.dataTransfer.files]);
  });
}

function addFiles(files) {
  files.forEach(f => {
    if (!pendingFiles.find(p => p.name === f.name && p.size === f.size)) {
      f._id = generateId(); // inject unique ID
      pendingFiles.push(f);
    }
  });
  renderFileList();
}

function removeFile(idx) { pendingFiles.splice(idx, 1); renderFileList(); }
function clearFiles()     { pendingFiles = []; renderFileList(); }

function renderFileList() {
  const list = document.getElementById('fileList');
  if(!list) return;
  list.innerHTML = '';
  pendingFiles.forEach((file, idx) => {
    const [icon, cls] = getFileIcon(file.type, file.name);
    const item = document.createElement('div');
    item.className = 'file-item';
    item.id = `fi-${idx}`;
    item.innerHTML = `
      <div class="file-icon ${cls}">${icon}</div>
      <div class="file-info">
        <div class="file-name">${escHtml(file.name)}</div>
        <div class="file-size">${fmtBytes(file.size)}</div>
      </div>
      <div class="file-status" id="fst-${idx}"><span class="badge badge-orange">Queued</span></div>
      <button class="file-remove" onclick="removeFile(${idx})" title="Remove">✕</button>
    `;
    list.appendChild(item);
  });
  document.getElementById('fileListWrap').classList.toggle('hidden', pendingFiles.length === 0);
}

// ── Send Files ─────────────────────────────────────────────
async function sendFiles() {
  if (!socket.connected) {
    showToast('Not connected to central server.', 'error'); return;
  }
  if (!pendingFiles.length || isSending) return;

  isSending = true;
  document.getElementById('sendBtn').disabled = true;
  document.getElementById('fileListWrap').classList.add('hidden');
  document.getElementById('progressPanel').classList.remove('hidden');

  for (let i = 0; i < pendingFiles.length; i++) {
    await sendOneFile(pendingFiles[i], i);
  }

  isSending = false;
  document.getElementById('progressPanel').classList.add('hidden');
  document.getElementById('donePanel').classList.remove('hidden');
  showToast('🎉 All files sent successfully!', 'success');
}

function sendOneFile(file, idx) {
  return new Promise((resolve) => {
    // 1. Emit metadata
    const meta = { fileId: file._id, name: file.name, size: file.size, type: file.type || 'application/octet-stream' };
    
    // We encrypt just the file name for total privacy, size/type is fine to act as cleartext headers
    meta.name = CryptoJS.AES.encrypt(file.name, SECRET_KEY).toString();
    socket.emit('file-meta', meta);

    const statusEl = document.getElementById(`fst-${idx}`);
    if (statusEl) statusEl.innerHTML = '<span class="badge badge-blue">Sending…</span>';

    document.getElementById('currentFileName').textContent = file.name;
    document.getElementById('statTotal').textContent = fmtBytes(file.size);

    let offset = 0;
    let lastTime = Date.now(), lastOffset = 0;
    let inFlight = 0;
    let isFinishedReading = false;

    function checkQueue() {
      if (isFinishedReading) return;
      while (inFlight < MAX_IN_FLIGHT && offset < file.size) {
        readNextChunk();
      }
    }

    function readNextChunk() {
      if (offset >= file.size) return;
      
      const currentOffset = offset;
      const slice = file.slice(currentOffset, currentOffset + CHUNK_SIZE);
      offset += CHUNK_SIZE; // Claim the offset immediately so next loop gets next chunk
      inFlight++;

      slice.arrayBuffer().then(async (buf) => {
        // Yield to UI
        await new Promise(r => setTimeout(r, 0));

        // Encrypt and send
        const encryptedBase64 = encryptChunk(buf);
        socket.emit('file-chunk', { fileId: file._id, data: encryptedBase64 });
      });
    }

    // Acknowledge logic: triggers from chunk-ack
    currentAckCallback = () => {
      inFlight--;
      lastOffset += CHUNK_SIZE;
      const displaySent = Math.min(lastOffset, file.size);

      // Progress Update
      const pct = Math.min(100, Math.round(displaySent / file.size * 100));
      document.getElementById('progressBar').style.width = pct + '%';
      document.getElementById('statSent').textContent    = fmtBytes(displaySent);
      document.getElementById('statPct').textContent     = pct + '%';

      const now = Date.now();
      if (now - lastTime >= 500) {
        document.getElementById('statSpeed').textContent = fmtSpeed(inFlight > 0 ? (CHUNK_SIZE * MAX_IN_FLIGHT) / ((now - lastTime) / 1000) : 0);
        lastTime = now;
      }

      if (displaySent >= file.size && !isFinishedReading) {
        isFinishedReading = true;
        // Complete
        socket.emit('transfer-complete', { fileId: file._id });
        if (statusEl) statusEl.innerHTML = '<span class="badge badge-green">Done ✓</span>';
        currentAckCallback = null;
        resolve();
      } else {
        // Keep filling the pipe
        checkQueue();
      }
    };

    // Kickstart pipeline
    checkQueue();
  });
}

function resetSender() {
  pendingFiles = []; isSending = false;
  document.getElementById('donePanel').classList.add('hidden');
  document.getElementById('fileListWrap').classList.add('hidden');
  document.getElementById('sendBtn').disabled = false;
  document.getElementById('progressBar').style.width = '0%';
  renderFileList();
}

// ── Receive Files ──────────────────────────────────────────
function onFileMeta(msg) {
  // Decrypt the real file name
  try {
    const bytes = CryptoJS.AES.decrypt(msg.name, SECRET_KEY);
    msg.name = bytes.toString(CryptoJS.enc.Utf8);
  } catch(e) {
    msg.name = "EncryptedFile.bin";
  }

  activeTransfers.set(msg.fileId, {
    meta: msg,
    chunks: [],
    received: 0,
    startTime: Date.now()
  });

  document.getElementById('receiverWaiting').classList.add('hidden');
  document.getElementById('receivingProgress').classList.remove('hidden');
  
  document.getElementById('rcvFileName').textContent  = msg.name;
  document.getElementById('rcvStatTotal').textContent = fmtBytes(msg.size);
  document.getElementById('rcvProgressBar').style.width = '0%';
  showToast(`📥 Receiving "${msg.name}"…`, 'info');
}

async function onFileChunk(msg) {
  // msg.data is Base64 ciphertext
  const transfer = activeTransfers.get(msg.fileId);
  if (!transfer) return;

  // Decrypt heavily
  // Using Promise to not completely starve the DOM thread
  const buffer = await new Promise(r => {
    setTimeout(() => {
      try {
        r(decryptChunk(msg.data));
      } catch(e) {
        console.error('Decryption failed', e);
        r(null);
      }
    }, 0);
  });
  
  if(!buffer) return;

  transfer.chunks.push(buffer);
  transfer.received += buffer.byteLength;

  // UI update
  const pct     = Math.min(100, Math.round(transfer.received / transfer.meta.size * 100));
  const elapsed = Math.max(0.001, (Date.now() - transfer.startTime) / 1000);
  
  document.getElementById('rcvProgressBar').style.width    = pct + '%';
  document.getElementById('rcvStatReceived').textContent   = fmtBytes(transfer.received);
  document.getElementById('rcvStatPct').textContent        = pct + '%';
  // Update speed every 250ms dynamically roughly
  document.getElementById('rcvStatSpeed').textContent      = fmtSpeed(transfer.received / elapsed);

  // Acknowledge receipt to unlock Sender's next chunk
  socket.emit('chunk-ack', { fileId: msg.fileId });
}

function onTransferComplete(msg) {
  const transfer = activeTransfers.get(msg.fileId);
  if (!transfer) return;

  const blob = new Blob(transfer.chunks, { type: transfer.meta.type || 'application/octet-stream' });
  const url  = URL.createObjectURL(blob);
  
  receivedFiles.push({
    name: transfer.meta.name,
    size: transfer.meta.size,
    type: transfer.meta.type,
    url
  });
  
  renderReceivedFiles();
  activeTransfers.delete(msg.fileId);

  // If no more active transfers
  if (activeTransfers.size === 0) {
    document.getElementById('receivingProgress').classList.add('hidden');
    document.getElementById('receiverWaiting').classList.remove('hidden');
    document.getElementById('receiverWaiting').querySelector('.text-muted').textContent = 'Waiting for more files...';
  }
  
  showToast(`✅ "${transfer.meta.name}" ready to download!`, 'success');
}

function renderReceivedFiles() {
  const wrap = document.getElementById('receivedFilesWrap');
  wrap.innerHTML = `<div class="section-title" style="margin-top:16px;">Received Files (${receivedFiles.length})</div>
    <div class="file-list">
      ${receivedFiles.map(f => {
        const [icon, cls] = getFileIcon(f.type, f.name);
        return `<div class="file-item">
          <div class="file-icon ${cls}">${icon}</div>
          <div class="file-info">
            <div class="file-name">${escHtml(f.name)}</div>
            <div class="file-size">${fmtBytes(f.size)}</div>
          </div>
          <a href="${f.url}" download="${escHtml(f.name)}" class="btn btn-primary btn-sm">⬇ Download</a>
        </div>`;
      }).join('')}
    </div>`;
}

// ── Socket.io ──────────────────────────────────────────────
function initSocket() {
  socket = io();
  setConnStatus('connecting');

  socket.on('connect', () => {
    setConnStatus('connected');
    if (MY_ROLE === 'sender') {
      socket.emit('create-room', ROOM_CODE, () => {});
    } else {
      socket.emit('join-room', ROOM_CODE, (res) => {
        if (!res.success) {
          showToast(res.error || 'Room not found. It may have expired.', 'error');
          setTimeout(() => window.location.href = '/', 3000);
        } else {
          document.getElementById('peerBadge').textContent = '🟢 Online';
          document.getElementById('peerBadge').className   = 'badge badge-green';
        }
      });
    }
  });

  socket.on('peer-joined', () => {
    document.getElementById('peerBadge').textContent = '🟢 Online';
    document.getElementById('peerBadge').className   = 'badge badge-green';
    showToast('Receiver connected!', 'success');
  });

  socket.on('peer-left', () => {
    document.getElementById('peerBadge').textContent = '🔴 Left';
    document.getElementById('peerBadge').className   = 'badge badge-red';
  });

  socket.on('disconnect', () => setConnStatus('offline'));

  // File Transfer Events
  socket.on('file-meta', onFileMeta);
  socket.on('file-chunk', onFileChunk);
  socket.on('chunk-ack', (data) => {
    if (currentAckCallback) {
      const cb = currentAckCallback;
      currentAckCallback = null;
      cb();
    }
  });
  socket.on('transfer-complete', onTransferComplete);
}

// ── Boot ───────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initUI();
  initDropZone();
  initSocket();
});
