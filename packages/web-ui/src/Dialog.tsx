'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

import { Action } from './components';

export type DialogProps = {
  title: string;
  open: boolean;
  onDismiss: () => void;
  children: ReactNode;
};

/** Keep the invoker mounted while open. If it disappears, return to the current main region. */
export function Dialog({ title, open, onDismiss, children }: DialogProps) {
  const heading = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    const origin = document.activeElement;
    const shell = dialog.closest('.rmz-shell');
    dialog.showModal();
    return () => {
      dialog.close();
      if (origin instanceof HTMLElement && origin !== document.body && shell?.contains(origin)) {
        origin.focus();
        if (document.activeElement === origin) return;
      }
      shell?.querySelector('main')?.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <dialog ref={ref} aria-labelledby={heading} className="rmz-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}>
      <div className="rmz-card-head">
        <h2 id={heading}>{title}</h2>
        <Action tone="secondary" onClick={onDismiss}>Close</Action>
      </div>
      {children}
    </dialog>
  );
}
