(function initGuideCopyButtons() {
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-copy-target]');
    if (!btn) return;
    const targetId = btn.getAttribute('data-copy-target');
    const el = targetId ? document.getElementById(targetId) : null;
    if (!el) return;
    const text = el.textContent.trim();
    if (!text) return;
    const prev = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand?.('copy');
      ta.remove();
    }
    btn.textContent = 'Copied!';
    setTimeout(() => {
      btn.textContent = prev;
    }, 1600);
  });
})();
