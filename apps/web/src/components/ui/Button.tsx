import type { ComponentProps, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { cn } from '../../lib/format';
import { Spinner } from './Spinner';
import { Tooltip } from './Tooltip';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
export type ButtonSize = 'sm' | 'md';

const base =
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border font-medium transition-colors select-none disabled:cursor-not-allowed disabled:opacity-55';

const variants: Record<ButtonVariant, string> = {
  primary: 'border-accent bg-accent text-accent-fg hover:enabled:bg-accent-hover hover:enabled:border-accent-hover',
  secondary: 'border-border-strong bg-surface text-fg hover:enabled:bg-surface-2',
  ghost: 'border-transparent bg-transparent text-muted hover:enabled:bg-surface-2 hover:enabled:text-fg',
  danger: 'border-danger bg-danger text-white hover:enabled:opacity-90',
  'danger-ghost': 'border-transparent bg-transparent text-danger hover:enabled:bg-danger-soft',
};

const sizes: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-[13px]',
  md: 'h-8 px-3 text-[13px]',
};

export function buttonClasses(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', className?: string): string {
  return cn(base, variants[variant], sizes[size], className);
}

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  /** Shown as a tooltip (and announced) when the button is disabled. */
  disabledReason?: string | null;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  disabledReason,
  disabled,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;
  const button = (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={buttonClasses(variant, size, className)}
      {...rest}
    >
      {loading ? <Spinner size={13} label="Working" /> : icon}
      {children}
    </button>
  );
  if (disabled && disabledReason) {
    // Disabled buttons do not receive pointer or focus events; the focusable wrapper does.
    return (
      <Tooltip content={disabledReason}>
        <span tabIndex={0} className="inline-flex rounded-md">
          {button}
        </span>
      </Tooltip>
    );
  }
  return button;
}

export interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  label: string;
  icon: ReactNode;
  variant?: 'ghost' | 'secondary' | 'danger-ghost';
  size?: 'sm' | 'md';
  showTooltip?: boolean;
}

export function IconButton({ label, icon, variant = 'ghost', size = 'md', className, showTooltip = true, type = 'button', ...rest }: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={label}
      className={cn(
        base,
        variants[variant],
        size === 'sm' ? 'h-7 w-7' : 'h-8 w-8',
        'px-0',
        className,
      )}
      {...rest}
    >
      {icon}
    </button>
  );
  return showTooltip ? <Tooltip content={label}>{button}</Tooltip> : button;
}

export interface ButtonLinkProps extends LinkProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
}

export function ButtonLink({ variant = 'secondary', size = 'md', icon, className, children, ...rest }: ButtonLinkProps) {
  return (
    <Link className={buttonClasses(variant, size, typeof className === 'string' ? className : undefined)} {...rest}>
      {icon}
      {children}
    </Link>
  );
}
