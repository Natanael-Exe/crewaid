import { Input, ListBox, Select } from '@heroui/react';
import { useRef, useState, type ReactNode } from 'react';
import { InlineSelect } from '../components/ui';

export const FIELD_LABEL = 'mb-1.5 block text-caption text-muted';

/** The key a picker uses for "none", since a ListBox key cannot be null. */
const NONE = '__none__';

export type PickerOption = {
  readonly id: string;
  readonly label: string;
  readonly adornment?: ReactNode;
};

/**
 * One choice from a list, or none — an assignee, a goal, a project.
 * `variant="inline"` renders the compact InlineSelect for dense detail
 * rails; `variant="secondary"` (default) uses HeroUI Select.
 */
export function Picker({
  label,
  value,
  options,
  noneLabel,
  onChange,
  className,
  appearance = 'default',
}: {
  label: string;
  value: string | null;
  options: readonly PickerOption[];
  /** Offered first; choosing it answers null. Omit for a required choice. */
  noneLabel?: string;
  onChange: (value: string | null) => void;
  className?: string;
  appearance?: 'default' | 'inline';
}) {
  const allOptions = [
    ...(noneLabel === undefined ? [] : [{ id: NONE, label: noneLabel }]),
    ...options,
  ];
  const handleChange = (key: unknown) => {
    if (typeof key !== 'string') return;
    onChange(key === NONE ? null : key);
  };

  if (appearance === 'inline') {
    return (
      <InlineSelect.Root
        aria-label={label}
        value={value ?? NONE}
        onChange={handleChange}
        className={className ?? 'min-w-0 w-full'}
      >
        <InlineSelect.Trigger className="w-full justify-between">
          <InlineSelect.Value className="truncate" />
          <InlineSelect.Indicator />
        </InlineSelect.Trigger>
        <InlineSelect.Popover>
          <ListBox>
            {allOptions.map((option) => (
              <ListBox.Item key={option.id} id={option.id} textValue={option.label}>
                <span className="flex min-w-0 items-center gap-2">
                  {'adornment' in option ? option.adornment : null}
                  <span className="truncate">{option.label}</span>
                </span>
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </InlineSelect.Popover>
      </InlineSelect.Root>
    );
  }

  return (
    <Select
      aria-label={label}
      variant="secondary"
      value={value ?? NONE}
      onChange={handleChange}
      className={className ?? 'min-w-0 w-full'}
    >
      <Select.Trigger>
        {/* `select__value` is `flex-1` without `min-w-0`, so a long goal or
            task title would widen it past the chevron instead of truncating. */}
        <Select.Value className="min-w-0 truncate" />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox>
          {allOptions.map((option) => (
            <ListBox.Item key={option.id} id={option.id} textValue={option.label}>
              <span className="flex min-w-0 items-center gap-2">
                {'adornment' in option ? option.adornment : null}
                <span className="truncate">{option.label}</span>
              </span>
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

/**
 * A date that saves itself as it is edited. A pick from the calendar saves at
 * once; typing saves when the field is left. A browser reports a whole date
 * after every typed segment, so saving each report would store the wrong dates
 * passed through on the way, and the answer to one would replace the next.
 */
export function DateField({
  label,
  value,
  onSave,
  className = '',
}: {
  label: string;
  value: string | null;
  onSave: (value: string | null) => void;
  className?: string;
}) {
  const saved = value ?? '';
  const [draft, setDraft] = useState(saved);
  const [seen, setSeen] = useState(saved);
  const typing = useRef(false);
  if (seen !== saved) {
    setSeen(saved);
    setDraft(saved);
  }
  const save = (next: string) => {
    if (next !== saved) onSave(next === '' ? null : next);
  };
  return (
    <Input
      variant="secondary"
      aria-label={label}
      type="date"
      value={draft}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setDraft(saved);
        typing.current = event.key !== 'Escape';
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
      onChange={(event) => {
        setDraft(event.target.value);
        if (!typing.current) save(event.target.value);
      }}
      onBlur={(event) => {
        if (!typing.current) return;
        typing.current = false;
        // Half a date reads as an empty one; only a cleared field means none.
        if (event.currentTarget.validity.badInput) setDraft(saved);
        else save(draft);
      }}
      className={`h-8 w-full tabular-nums ${className}`}
    />
  );
}
