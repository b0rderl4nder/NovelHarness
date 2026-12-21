// A disclosure keeps the editor and scroll position in place. Only Escape
// restores launcher focus, so a click into the manuscript keeps its caret.
export function useDisclosure(React, open, close) {
  const trigger = React.useRef(null),
    surface = React.useRef(null);
  const callback = React.useRef(close);
  callback.current = close;
  // Bind dismissal before the first visible frame, including rapid keyboard input.
  React.useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const doc = trigger.current.ownerDocument;
    const away = (event) => {
      if (!trigger.current?.contains(event.target) && !surface.current?.contains(event.target))
        callback.current();
    };
    const escape = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      callback.current();
      trigger.current?.focus({ preventScroll: true });
    };
    doc.addEventListener('pointerdown', away, true);
    doc.addEventListener('focusin', away, true);
    doc.addEventListener('keydown', escape);
    return () => {
      doc.removeEventListener('pointerdown', away, true);
      doc.removeEventListener('focusin', away, true);
      doc.removeEventListener('keydown', escape);
    };
  }, [open]);
  return { trigger, surface };
}

// Presentation routing only. Books, sessions, documents and tasks remain owned
// by the original native catalogs/VFS. No parallel conversation or editor store.
let navigator;
export function bindWorkspaceNavigator(value) {
  navigator = value;
  return () => {
    if (navigator === value) navigator = undefined;
  };
}
export function revealWorkspace(bookId, params = {}) {
  return navigator?.reveal(bookId, params) ?? false;
}
export function revealDialogue() {
  navigator?.dialogue();
}
