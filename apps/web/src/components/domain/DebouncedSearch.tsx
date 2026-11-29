import { useEffect, useRef, useState } from 'react';
import { SearchInput } from '../ui/Form';

/** Search box that keeps typing local and reports the value after a short pause. */
export function DebouncedSearch({
  value,
  onChange,
  label,
  placeholder,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  placeholder?: string;
  className?: string;
}) {
  const [text, setText] = useState(value);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text === value) return;
    const t = setTimeout(() => onChangeRef.current(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text, value]);

  return (
    <SearchInput
      aria-label={label}
      placeholder={placeholder ?? label}
      value={text}
      onChange={(e) => setText(e.target.value)}
      className={className}
    />
  );
}
