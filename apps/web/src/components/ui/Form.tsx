import { useId, type ComponentProps, type ReactNode } from 'react';
import { cn } from '../../lib/format';

const control =
  'block w-full rounded-md border bg-surface px-2.5 text-[13px] text-fg placeholder:text-subtle transition-colors disabled:cursor-not-allowed disabled:bg-surface-2 disabled:text-subtle focus-visible:outline-2 focus-visible:outline-offset-0';

function controlClass(invalid: boolean | undefined, className?: string) {
  return cn(control, invalid ? 'border-danger' : 'border-border-strong hover:enabled:border-subtle', className);
}

export interface FieldProps {
  label: ReactNode;
  /** Render prop receives the generated id and aria props for the control. */
  children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactNode;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  className?: string;
  labelHidden?: boolean;
}

/** Label + control + hint + error, with ids wired for screen readers. */
export function Field({ label, children, hint, error, required, className, labelHidden }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <label htmlFor={id} className={cn('text-[13px] font-medium text-fg', labelHidden && 'sr-only')}>
        {label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
      {hint ? (
        <p id={hintId} className="text-xs text-subtle">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface InputProps extends ComponentProps<'input'> {
  invalid?: boolean;
}

export function Input({ invalid, className, ...rest }: InputProps) {
  return <input className={controlClass(invalid ?? rest['aria-invalid'] === true, cn('h-8', className))} {...rest} />;
}

export interface TextareaProps extends ComponentProps<'textarea'> {
  invalid?: boolean;
}

export function Textarea({ invalid, className, rows = 3, ...rest }: TextareaProps) {
  return <textarea rows={rows} className={controlClass(invalid ?? rest['aria-invalid'] === true, cn('py-1.5', className))} {...rest} />;
}

export interface SelectProps extends ComponentProps<'select'> {
  invalid?: boolean;
}

export function Select({ invalid, className, children, ...rest }: SelectProps) {
  return (
    <select className={controlClass(invalid ?? rest['aria-invalid'] === true, cn('h-8 pr-7', className))} {...rest}>
      {children}
    </select>
  );
}

export interface CheckboxProps extends Omit<ComponentProps<'input'>, 'type'> {
  label: ReactNode;
  description?: ReactNode;
}

export function Checkbox({ label, description, className, id, ...rest }: CheckboxProps) {
  const generated = useId();
  const inputId = id ?? generated;
  return (
    <div className={cn('flex items-start gap-2', className)}>
      <input id={inputId} type="checkbox" className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--c-accent)]" {...rest} />
      <label htmlFor={inputId} className="text-[13px] leading-tight">
        <span className="text-fg">{label}</span>
        {description ? <span className="mt-0.5 block text-xs text-subtle">{description}</span> : null}
      </label>
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}

export function Switch({ checked, onChange, label, description, disabled, className }: SwitchProps) {
  const id = useId();
  const descId = `${id}-desc`;
  return (
    <div className={cn('flex items-start gap-2.5', className)}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={description ? descId : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative mt-px inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-60',
          checked ? 'border-accent bg-accent' : 'border-border-strong bg-surface-3',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'inline-block h-3 w-3 rounded-full bg-white shadow-sm transition-transform',
            checked ? 'translate-x-[15px]' : 'translate-x-[2px]',
          )}
        />
      </button>
      <div className="leading-tight">
        <label htmlFor={id} className="text-[13px] text-fg">
          {label}
        </label>
        {description ? (
          <p id={descId} className="mt-0.5 text-xs text-subtle">
            {description}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Search input with leading icon slot. */
export function SearchInput({ className, ...rest }: InputProps) {
  return (
    <div className={cn('relative', className)}>
      <svg aria-hidden="true" viewBox="0 0 16 16" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" fill="none">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <Input type="search" className="pl-8" {...rest} />
    </div>
  );
}
