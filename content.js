/**
 * Tab Napper - content script.
 *
 * Its only job: tell the background worker whether this page holds something
 * the user would lose if the tab were unloaded (text typed into a form or a
 * contenteditable field that has not been submitted yet).
 *
 * Chrome's own tab discarding is happy to throw that away, which is why we
 * never sleep such a tab by default.
 */
(() => {
  const FLAG = '__tabNapperContentLoaded';
  if (window[FLAG]) return;
  window[FLAG] = true;

  const dirty = new Set();
  let lastSent = null;
  let sendTimer = null;

  const isField = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  };

  const hasContent = (node) => {
    if (!node) return false;
    if (node.isContentEditable) return (node.innerText || '').trim().length > 0;
    if (isField(node)) {
      if (node.tagName === 'SELECT') return false;
      if (node.type === 'checkbox' || node.type === 'radio' || node.type === 'submit' || node.type === 'button') {
        return false;
      }
      if (node.type === 'file') return !!(node.files && node.files.length);
      return String(node.value || '').length > 0;
    }
    return false;
  };

  const isDirtyNow = () => dirty.size > 0;

  const report = () => {
    const value = isDirtyNow();
    if (value === lastSent) return;
    lastSent = value;
    try {
      const result = chrome.runtime.sendMessage({ type: 'tn:dirty', dirty: value });
      // The service worker may be asleep or the extension may have been
      // reloaded; both reject with "Receiving end does not exist".
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* extension context invalidated - ignore */
    }
  };

  const scheduleReport = () => {
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      report();
    }, 250);
  };

  const handle = (event) => {
    const target = event.target;
    if (!target) return;
    if (target.isContentEditable) {
      if (hasContent(target)) dirty.add(target);
      else dirty.delete(target);
      scheduleReport();
      return;
    }
    if (isField(target)) {
      if (hasContent(target)) dirty.add(target);
      else dirty.delete(target);
      scheduleReport();
    }
  };

  document.addEventListener('input', handle, true);
  document.addEventListener('change', handle, true);
  document.addEventListener('focusout', handle, true);

  // A page that navigates away or reloads drops everything, so the fresh
  // document starts clean; no cleanup needed here.

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'tn:probe') return undefined;
    sendResponse({ dirty: isDirtyNow(), fields: dirty.size });
    return undefined;
  });
})();
