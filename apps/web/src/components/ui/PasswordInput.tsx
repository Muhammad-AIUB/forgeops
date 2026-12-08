import { useState, type ReactNode, type Ref } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { cn } from '../../lib/format';
import { Input, type InputProps } from './Form';

export interface PasswordInputProps extends Omit<InputProps, 'type'> {
  ref?: Ref<HTMLInputElement>;
  /** What the field holds, for the toggle's accessible name ("Show {fieldName}"). Default: "password". */
  fieldName?: string;
  /** Optional decorative icon placed at the start of the control. */
  leadingIcon?: ReactNode;
}

/**
 * Password control with a show/hide toggle, shared by the auth pages (sign-in and invitation acceptance). The toggle
 * is a real button (keyboard reachable, never submits the form) whose accessible name says what it will do. The value
 * is never changed by toggling.
 */
export function PasswordInput({ fieldName = 'password', leadingIcon, className, id, ...rest }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      {leadingIcon ? (
        <span aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle">
          {leadingIcon}
        </span>
      ) : null}
      <Input {...rest} id={id} type={visible ? 'text' : 'password'} className={cn(leadingIcon ? 'pl-9' : undefined, 'pr-[4.75rem]', className)} />
      <button
        type="button"
        aria-controls={id}
        aria-label={`${visible ? 'Hide' : 'Show'} ${fieldName}`}
        onClick={() => setVisible((v) => !v)}
        className="absolute right-1.5 top-1/2 inline-flex h-7 -translate-y-1/2 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-visible:outline-2"
      >
        {visible ? <EyeOff aria-hidden="true" size={14} /> : <Eye aria-hidden="true" size={14} />}
        <span aria-hidden="true">{visible ? 'Hide' : 'Show'}</span>
      </button>
    </div>
  );
}
