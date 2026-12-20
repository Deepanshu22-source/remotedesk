(function initSharingOverlay() {
  const pill = document.getElementById('crdPill');
  const label = document.getElementById('overlayLabel');
  const pauseBtn = document.getElementById('btnOverlayPause');
  const stopBtn = document.getElementById('btnOverlayStop');
  const openBtn = document.getElementById('btnOverlayOpen');

  function applyState(state) {
    if (!state) return;
    const peer = state.peerName ? String(state.peerName) : 'a remote device';
    const paused = Boolean(state.paused);
    pill.classList.toggle('paused', paused);
    label.textContent = paused
      ? `Sharing paused with ${peer}.`
      : `Your desktop is shared with ${peer}.`;
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  }

  openBtn.addEventListener('click', () => window.remoteDeskOverlay.openMainWindow());
  pauseBtn.addEventListener('click', () => window.remoteDeskOverlay.togglePause());
  stopBtn.addEventListener('click', () => window.remoteDeskOverlay.stopSharing());

  window.remoteDeskOverlay.onState(applyState);
  window.remoteDeskOverlay.requestState().then(applyState).catch(() => {});
})();
