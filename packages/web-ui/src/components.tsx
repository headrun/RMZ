import { Children, useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { campusTheme } from '@rmz/design-tokens';

import { CampusDrawing } from './CampusDrawing';
import { webTheme } from './theme';

function classes(base: string, extra?: string) {
  return extra ? `${base} ${extra}` : base;
}

export type NavigationItem = { label: string; href: string; current?: boolean };
export type PortalShellProps = {
  title: string;
  eyebrow?: ReactNode;
  description?: ReactNode;
  scope?: ReactNode;
  actions?: ReactNode;
  nav?: readonly NavigationItem[];
  className?: string;
  children: ReactNode;
};

export function PortalShell({ title, eyebrow, description, scope, actions, nav, children, className }: PortalShellProps) {
  const mainId = useId();
  return (
    <div className={classes('rmz-shell', className)} style={webTheme}>
      <a className="rmz-skip" href={`#${mainId}`}>Skip to content</a>
      <header className="rmz-header">
        <div className="rmz-container rmz-header-row">
          <div className="rmz-brand">
            <strong>RMZ</strong><span>Campus</span>
          </div>
          {scope != null && <div className="rmz-scope">{scope}</div>}
        </div>
        {!!nav?.length && (
          <nav className="rmz-container rmz-navigation" aria-label="Portal">
            {nav.map(({ label, href, current }) => (
              <a key={href} href={href} aria-current={current ? 'page' : undefined}>{label}</a>
            ))}
          </nav>
        )}
      </header>
      <main className="rmz-container rmz-main" id={mainId} tabIndex={-1}>
        <div className="rmz-intro">
          <div>
            {eyebrow != null && <div className="rmz-eyebrow">{eyebrow}</div>}
            <h1>{title}</h1>
            {description != null && <div className="rmz-description">{description}</div>}
          </div>
          {actions != null ? <div className="rmz-actions">{actions}</div> : description != null && <CampusDrawing />}
        </div>
        {children}
      </main>
    </div>
  );
}

export type CardProps = Omit<ComponentPropsWithRef<'section'>, 'title'> & {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
};

export function Card({ title, description, actions, children, className, ...props }: CardProps) {
  const headingId = useId();
  return (
    <section aria-labelledby={title != null && !props['aria-label'] ? headingId : undefined}
      {...props} className={classes('rmz-card', className)}>
      {(title != null || description != null || actions != null) && (
        <div className="rmz-card-head">
          <div>
            {title != null && <h2 id={headingId}>{title}</h2>}
            {description != null && <div className="rmz-description">{description}</div>}
          </div>
          {actions != null && <div className="rmz-actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function CardGrid({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return <div {...props} className={classes('rmz-grid', className)} />;
}

export type ActionProps = ComponentPropsWithRef<'button'> & {
  tone?: 'primary' | 'secondary' | 'danger';
  busy?: boolean;
};

export function Action({ tone = 'primary', type = 'button', busy, disabled, className, children, ...props }: ActionProps) {
  const pending = busy || props['aria-busy'] === true || props['aria-busy'] === 'true';
  const unavailable = disabled || pending || props['aria-disabled'] === true || props['aria-disabled'] === 'true';
  return (
    <button {...props} type={type} className={classes('rmz-action', className)} data-tone={tone}
      aria-busy={pending || undefined} disabled={unavailable}>
      {pending && <span aria-hidden="true" className="rmz-working">…</span>}
      {children}
    </button>
  );
}

const statusIcons = {
  default: 'M12 11v5m0-9v.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  success: 'm7 12 3.5 3.5L17 9M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  loading: 'M7 3h10M7 21h10M8 3v4l4 5-4 5v4m8-18v4l-4 5 4 5v4',
  empty: 'M7 12h10M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  pending: 'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  error: 'M12 8v5m0 3v.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  denied: 'M5 5l14 14M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z',
  offline: 'M2 2l20 20M8 5.5a16 16 0 0 1 14 3M2 8.5l2-1M5 12a10 10 0 0 1 3-1.5m5-.5q4 .5 6 2M8 16q4-3 8 0m-4 3h.1',
  locked: 'M7 10V7a5 5 0 0 1 10 0v3M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm6 4v3',
  conflict: 'M12 9v4m0 4v.1M10 4q2-3 4 0l8 14q1 3-2 3H4q-3 0-2-3Z',
} as const;
export type StatusState = keyof typeof statusIcons;
export type StatusProps = ComponentPropsWithRef<'div'> & { state: StatusState };

export function Status({ state, children, className, ...props }: StatusProps) {
  const urgent = state === 'error' || state === 'denied' || state === 'locked';
  return (
    <div role={urgent ? 'alert' : 'status'} aria-atomic="true" {...props}
      className={classes('rmz-status', className)} data-state={state}>
      <svg className="rmz-status-mark" aria-hidden="true" focusable="false" width="22" height="22"
        viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={campusTheme.stroke.icon}
        strokeLinecap="round" strokeLinejoin="round">
        <path d={statusIcons[state]} />
      </svg>
      <div>{children}</div>
    </div>
  );
}

export type FieldProps = Omit<ComponentPropsWithRef<'input'>, 'children'> & {
  label: string;
  hint?: ReactNode;
  error?: ReactNode;
};

export function Field({ id, label, hint, error, className, ...props }: FieldProps) {
  const uniqueId = useId();
  const inputId = id ?? uniqueId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [props['aria-describedby'], hintId, errorId].filter(Boolean).join(' ');
  return (
    <div className="rmz-field">
      <label htmlFor={inputId}>{label}</label>
      {hintId && <div className="rmz-hint" id={hintId}>{hint}</div>}
      <input {...props} className={classes('rmz-input', className)} id={inputId}
        aria-describedby={describedBy || undefined} aria-invalid={errorId ? true : props['aria-invalid']} />
      {errorId && <div role="alert" className="rmz-field-error" id={errorId}>{error}</div>}
    </div>
  );
}

export type ListDetailProps = ComponentPropsWithRef<'div'> & { list: ReactNode };
export function ListDetail({ list, children, className, ...props }: ListDetailProps) {
  return (
    <div {...props} className={classes('rmz-list-detail', className)}>
      <div>{list}</div>
      <div>{children}</div>
    </div>
  );
}

export function ItemList({ children, className, ...props }: ComponentPropsWithRef<'ul'>) {
  return (
    <ul role="list" {...props} className={classes('rmz-list', className)}>
      {Children.map(children, (child) => child == null ? null : <li>{child}</li>)}
    </ul>
  );
}

export type DetailProps = ComponentPropsWithRef<'dl'> & {
  items: readonly { label: string; value: ReactNode }[];
};
export function Detail({ items, className, ...props }: DetailProps) {
  return (
    <dl {...props} className={classes('rmz-detail', className)}>
      {items.map(({ label, value }) => (
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}
