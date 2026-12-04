import {
  Select,
  type SelectIndicatorProps,
  type SelectPopoverProps,
  type SelectProps,
  type SelectTriggerProps,
  type SelectValueProps,
} from '@heroui/react';
import { IconSelector } from '@tabler/icons-react';
import { cx, composeTwRenderProps } from './compose';

/**
 * HeroUI's Select without the field chrome: the value reads as text in a
 * property row and only gains a tint when hovered or focused, the way a
 * detail pane's properties sit quietly until edited.
 */

export function InlineSelectRoot<T extends object, M extends 'single' | 'multiple' = 'single'>({
  className,
  ...props
}: SelectProps<T, M>) {
  return (
    <Select
      data-slot="inline-select"
      className={composeTwRenderProps(className, 'min-w-0')}
      {...props}
    />
  );
}

// HeroUI's trigger keeps its `py-2` field padding; under the fixed `h-8` that
// leaves a 16px box, and the value's overflow clipping cuts off anything taller
// (a 24px avatar, a text line's descenders). No vertical padding and centred
// items give the value the full row height.
// HeroUI's indicator is absolutely positioned and the trigger reserves room for
// it with `pe-7`; a symmetric `px-2` would override that and let a long value
// run underneath the chevron, so only the start padding is narrowed.
export function InlineSelectTrigger({ className, ...props }: SelectTriggerProps) {
  return (
    <Select.Trigger
      data-slot="inline-select-trigger"
      className={composeTwRenderProps(
        className,
        'h-8 min-h-8 items-center gap-1 rounded-lg border-0 bg-transparent ps-2 pe-7 py-0 text-footnote shadow-none data-[hovered=true]:bg-default data-[focus-visible=true]:bg-default data-[pressed=true]:bg-default',
      )}
      {...props}
    />
  );
}

export function InlineSelectValue({ className, ...props }: SelectValueProps) {
  return (
    <Select.Value
      data-slot="inline-select-value"
      className={composeTwRenderProps(
        className,
        'min-w-0 text-foreground data-[placeholder=true]:text-muted',
      )}
      {...props}
    />
  );
}

export function InlineSelectIndicator({ children, className, ...props }: SelectIndicatorProps) {
  return (
    <Select.Indicator
      data-slot="inline-select-indicator"
      className={cx('shrink-0 text-muted', className)}
      {...props}
    >
      {children ?? <IconSelector className="size-3.5" stroke={1.75} aria-hidden />}
    </Select.Indicator>
  );
}

export function InlineSelectPopover({
  className,
  placement = 'bottom end',
  ...props
}: SelectPopoverProps) {
  return (
    <Select.Popover
      data-slot="inline-select-popover"
      placement={placement}
      className={composeTwRenderProps(className, 'min-w-52')}
      {...props}
    />
  );
}

export const InlineSelect = Object.assign(InlineSelectRoot, {
  Root: InlineSelectRoot,
  Trigger: InlineSelectTrigger,
  Value: InlineSelectValue,
  Indicator: InlineSelectIndicator,
  Popover: InlineSelectPopover,
});
