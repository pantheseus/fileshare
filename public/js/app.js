/* ============================================================
   app.js — Landing page logic (index.html)
   Connects to signaling server, creates/joins rooms
   ============================================================ */

const socket = io();

// ── Toast helper ────────────────────────────────────────────
function showToast(msg, type = 'info', duration = 3500) {
  const icons = { info: 'ℹ️', success: '✅', error: '❌', warning: '⚠️' };
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = `<span>${icons[type] || 'ℹ️'}</span><span>${msg}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('out');
    setTimeout(() => toast.remove(), 350);
  }, duration);
}

// ── Loading overlay ──────────────────────────────────────────
function showLoading(text) {
  const el = document.getElementById('loadingOverlay');
  document.getElementById('loadingText').textContent = text;
  el.style.display = 'flex';
  el.classList.remove('hidden');
}
function hideLoading() {
  document.getElementById('loadingOverlay').classList.add('hidden');
}

// ── Create Room ──────────────────────────────────────────────
function handleCreate() {
  showLoading('Creating room…');
  socket.emit('create-room', (res) => {
    hideLoading();
    if (res.success) {
      window.location.href = `/room.html?code=${res.code}&role=sender`;
    } else {
      showToast('Failed to create room. Please try again.', 'error');
    }
  });
}

// ── Join Room ────────────────────────────────────────────────
function handleJoin(e) {
  if (e) e.stopPropagation();
  const inputVal = document.getElementById('joinInput').value.trim();
  if (!inputVal || inputVal.length !== 5) {
    showToast('Please enter a valid 5-digit code.', 'warning');
    document.getElementById('joinInput').focus();
    return;
  }

  showLoading('Joining room…');
  socket.emit('join-room', inputVal, (res) => {
    hideLoading();
    if (res.success) {
      window.location.href = `/room.html?code=${res.code}&role=receiver`;
    } else {
      showToast(res.error || 'Could not join room.', 'error');
    }
  });
}

// ── Auto-fill from QR scan (?join=CODE) ─────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const urlParams = new URLSearchParams(window.location.search);
  const autoJoin  = (urlParams.get('join') || '').toUpperCase();
  if (autoJoin) {
    const input = document.getElementById('joinInput');
    if (input) {
      input.value = autoJoin;
      setTimeout(() => handleJoin(null), 600);
    }
  }
});

// ── Input keyboard shortcuts ─────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const input = document.getElementById('joinInput');
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleJoin(null);
    });
    input.addEventListener('input', () => {
      input.value = input.value.replace(/[^0-9]/g, '').substring(0, 5);
    });
  }
});
