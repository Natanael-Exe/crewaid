import { useState } from 'react';

/**
 * True for the single render in which a dialog goes from closed to open: the
 * time to fill its form.
 *
 * An effect on `isOpen` plus the props it reads would also run whenever those
 * props change, and the views behind a dialog get new ones with every live
 * update, which would clear the form under the person typing in it.
 */
export function useJustOpened(isOpen: boolean): boolean {
  const [wasOpen, setWasOpen] = useState(false);
  if (isOpen !== wasOpen) setWasOpen(isOpen);
  return isOpen && !wasOpen;
}
