import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { MENU_LABELS_EN, applicationMenuTemplate } from '../src/applicationMenu.js';
import { menuLabels } from '../src/menuLocale.js';
import { MENU_TRANSLATIONS } from '../src/menuTranslations.js';

/**
 * The application menu (CC-53).
 *
 * Asserted as a template rather than as a running menu: this is the one piece
 * of the app that no other test can see, and the request behind it ("when I
 * click File I should see New bot") is exactly a claim about what the template
 * contains and what pressing it does.
 */

function template(isMac: boolean, canCheckForUpdates = true) {
  const onNewBot = vi.fn();
  const onNewWindow = vi.fn();
  const onCheckForUpdates = vi.fn();
  const items = applicationMenuTemplate({
    isMac,
    labels: MENU_LABELS_EN,
    onNewBot,
    onNewWindow,
    canCheckForUpdates,
    onCheckForUpdates,
  });
  return { items, onNewBot, onNewWindow, onCheckForUpdates };
}

function submenu(item: MenuItemConstructorOptions | undefined): MenuItemConstructorOptions[] {
  if (item === undefined || !Array.isArray(item.submenu)) throw new Error('no such menu');
  return item.submenu;
}

function fileMenu(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return submenu(items.find((item) => item.label === 'File'));
}

function checkForUpdatesItem(items: MenuItemConstructorOptions[]) {
  return items
    .flatMap((item) => (Array.isArray(item.submenu) ? item.submenu : []))
    .filter((item) => item.label === 'Check for Updates…');
}

describe('the File menu', () => {
  it('offers New Bot ahead of New Window, with the accelerator an operator would try', () => {
    const { items } = template(true);
    const file = fileMenu(items);
    const labels = file.map((item) => item.label ?? item.type);

    expect(labels.slice(0, 2)).toEqual(['New Bot', 'New Window']);
    expect(file[0]?.accelerator).toBe('CmdOrCtrl+N');
  });

  it('announces New Bot rather than doing it, because the action is the renderer’s', () => {
    // R1: creating a bot is a POST to the orchestrator, and every orchestrator
    // call lives in the renderer. The menu's job is to say which command was
    // chosen.
    const { items, onNewBot, onNewWindow } = template(true);
    const file = fileMenu(items);

    (file[0]?.click as () => void)();
    expect(onNewBot).toHaveBeenCalledTimes(1);
    expect(onNewWindow).not.toHaveBeenCalled();

    (file[1]?.click as () => void)();
    expect(onNewWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps the app menu first on macOS and drops it elsewhere', () => {
    expect(template(true).items[0]?.role).toBe('appMenu');
    expect(template(false).items[0]?.role).not.toBe('appMenu');
  });

  it('closes a window on macOS and quits on the platforms that expect it', () => {
    // ⌘W closes what you are looking at; the app menu already carries Quit on
    // macOS, and Windows and Linux have no app menu to carry it.
    const mac = fileMenu(template(true).items);
    const other = fileMenu(template(false).items);

    expect(mac.at(-1)?.role).toBe('close');
    expect(other.at(-1)?.role).toBe('quit');
  });

  it('keeps the standard Edit, View and Window menus', () => {
    const roles = template(true).items.map((item) => item.role);
    expect(roles).toContain('editMenu');
    expect(roles).toContain('viewMenu');
    expect(roles).toContain('windowMenu');
  });
});

describe('Check for Updates…', () => {
  it('sits under About in the macOS app menu, which keeps its usual items', () => {
    const app = submenu(template(true).items[0]);
    expect(app.map((item) => item.role ?? item.label ?? item.type)).toEqual([
      'about',
      'Check for Updates…',
      'separator',
      'services',
      'separator',
      'hide',
      'hideOthers',
      'unhide',
      'separator',
      'quit',
    ]);
  });

  it('lives in Help on Windows and Linux, which have no app menu', () => {
    const { items } = template(false);
    const help = items.at(-1);
    expect(help?.role).toBe('help');
    expect(help?.label).toBe('Help');
    expect(submenu(help).map((item) => item.label)).toEqual(['Check for Updates…']);
    // And only there, never twice.
    expect(checkForUpdatesItem(items)).toHaveLength(1);
    expect(checkForUpdatesItem(template(true).items)).toHaveLength(1);
  });

  it('asks for a check when chosen, and is greyed where there is no feed', () => {
    for (const isMac of [true, false]) {
      const { items, onCheckForUpdates, onNewBot } = template(isMac);
      const [item] = checkForUpdatesItem(items);
      expect(item?.enabled).toBe(true);
      (item?.click as () => void)();
      expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
      expect(onNewBot).not.toHaveBeenCalled();

      const [greyed] = checkForUpdatesItem(template(isMac, false).items);
      expect(greyed?.enabled).toBe(false);
    }
  });
});

describe('the menu in another language', () => {
  it('reads each word in English until that language has it', () => {
    const french = MENU_TRANSLATIONS.fr;
    expect(french?.file).toBeDefined();
    const labels = menuLabels('fr');
    // Shipped words come from the translation...
    expect(labels.file).toBe(french?.file);
    // ...and every word the menu needs is there, in English where the
    // translation has not caught up yet.
    for (const key of Object.keys(MENU_LABELS_EN) as Array<keyof typeof MENU_LABELS_EN>) {
      expect(labels[key]).toBe(french?.[key] ?? MENU_LABELS_EN[key]);
    }
  });
});
