import { LocaleSchema, type Locale } from '@crewaid/shared';
import { LOCALE_CHANNEL, MENU_LABELS_EN, type MenuLabels } from './applicationMenu.js';
import { MENU_TRANSLATIONS } from './menuTranslations.js';
import { guardedIpc, type GuardedIpcOptions } from './tokenStore.js';

/**
 * The menu's words in `locale`, each one in English where that language has
 * not shipped it yet — the rule the rest of the app follows, so a new menu
 * string works before `pnpm i18n:translate` has run.
 */
export function menuLabels(locale: Locale): MenuLabels {
  return { ...MENU_LABELS_EN, ...MENU_TRANSLATIONS[locale] };
}

/**
 * A window says which language it shows, and the menu follows. Only a
 * language Crewaid offers is accepted; anything else changes nothing.
 */
export function registerLocaleIpc(
  options: GuardedIpcOptions & { readonly onLocale: (locale: Locale) => void },
): void {
  guardedIpc(options)(
    LOCALE_CHANNEL,
    (value) => {
      const parsed = LocaleSchema.safeParse(value);
      if (!parsed.success) return false;
      options.onLocale(parsed.data);
      return true;
    },
    { unauthorized: false, failed: false },
  );
}
