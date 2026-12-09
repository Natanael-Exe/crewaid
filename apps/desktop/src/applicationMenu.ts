import type { MenuItemConstructorOptions } from 'electron';

/**
 * The application menu, and the one channel it needs to reach the renderer.
 *
 * Why the menu is in the main process and the action is not
 *
 * macOS puts the menu bar at the top of the screen, outside every window, so a
 * menu is a main-process object whether or not the app draws its own: without
 * one, Electron installs a default that offers Electron's own items under the
 * product's name. The ACTION behind "New bot" is not a main-process thing at
 * all — creating a bot is a POST to the orchestrator, and R1 keeps every
 * orchestrator call in the renderer. So the menu item is a message: the main
 * process says which command was chosen, and the window that is already
 * holding the app's state does the work.
 *
 * That split is also why the accelerator lives here rather than in the
 * renderer's key handler: an accelerator the menu owns is drawn next to the
 * item and shows the operator what to press, and a menu that lists it while
 * the key does nothing is worse than no entry.
 */
export const NEW_BOT_CHANNEL = 'crewaid:menu:new-bot';

/**
 * The window's language, so the menu reads in it too. Here rather than
 * in `menuLocale.ts` because the preload imports this file, and that one
 * brings the locale contract with it.
 */
export const LOCALE_CHANNEL = 'crewaid:locale:set';

/**
 * The menu's own words, and those of the dialog "Check for Updates…" opens.
 * Edit, View and Window are Electron's roles, named by the OS.
 *
 * Flat on purpose: a language that has not caught up with a new key reads
 * that one key in English (`menuLabels`), which only works key by key.
 */
export type MenuLabels = {
  readonly file: string;
  readonly newBot: string;
  readonly newWindow: string;
  readonly help: string;
  readonly checkForUpdates: string;
  readonly updateUpToDate: string;
  readonly updateAvailable: string;
  readonly updateReady: string;
  readonly updateRunning: string;
  readonly updateDownloading: string;
  readonly updateCheckFailed: string;
  readonly updateCheckFailedDetail: string;
  readonly updateDownload: string;
  readonly updateRestart: string;
  readonly updateLater: string;
  readonly updateOk: string;
};

export const MENU_LABELS_EN: MenuLabels = {
  file: 'File',
  newBot: 'New Bot',
  newWindow: 'New Window',
  help: 'Help',
  checkForUpdates: 'Check for Updates…',
  updateUpToDate: '{app} {version} is currently the newest version available.',
  updateAvailable: '{app} {version} is available.',
  updateReady: '{app} {version} is ready to install.',
  updateRunning: 'You’re running {app} {version}.',
  updateDownloading:
    'It’s downloading now. When it’s done, restart from the update button at the top of the window.',
  updateCheckFailed: 'Couldn’t check for updates.',
  updateCheckFailedDetail: 'Check your internet connection and try again.',
  updateDownload: 'Download',
  updateRestart: 'Restart',
  updateLater: 'Later',
  updateOk: 'OK',
};

export interface ApplicationMenuPorts {
  /** macOS gets the app menu (About, Services, Hide, Quit) as the first entry. */
  readonly isMac: boolean;
  readonly labels: MenuLabels;
  readonly onNewBot: () => void;
  readonly onNewWindow: () => void;
  /** False where there is no update feed to ask (an unpackaged build): the item shows, greyed. */
  readonly canCheckForUpdates: boolean;
  readonly onCheckForUpdates: () => void;
}

/**
 * The template, as a pure function of the two actions it can take.
 *
 * Pure so the accelerator, the order and the platform difference can be
 * asserted without an Electron process: a menu is the one piece of an app that
 * is invisible to every other test, and the ZCode-shaped comparison this was
 * asked for ("when I click File I should see New bot") is exactly a claim about
 * what a template contains.
 */
export function applicationMenuTemplate(ports: ApplicationMenuPorts): MenuItemConstructorOptions[] {
  const checkForUpdates: MenuItemConstructorOptions = {
    id: 'crewaid.check-for-updates',
    label: ports.labels.checkForUpdates,
    enabled: ports.canCheckForUpdates,
    click: () => {
      ports.onCheckForUpdates();
    },
  };
  return [
    // Electron's own app menu, spelled out only to put Check for Updates…
    // under About, where macOS apps keep it.
    ...(ports.isMac
      ? [
          {
            role: 'appMenu' as const,
            submenu: [
              { role: 'about' as const },
              checkForUpdates,
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: ports.labels.file,
      submenu: [
        {
          id: 'crewaid.new-bot',
          label: ports.labels.newBot,
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            ports.onNewBot();
          },
        },
        {
          id: 'crewaid.new-window',
          label: ports.labels.newWindow,
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => {
            ports.onNewWindow();
          },
        },
        { type: 'separator' },
        // A window, not the app, on macOS: the platform's own convention is
        // that ⌘W closes what you are looking at and the app stays running —
        // and the app menu already carries Quit.
        ports.isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    // Windows and Linux have no app menu; Help is where their apps keep it.
    ...(ports.isMac
      ? []
      : [{ role: 'help' as const, label: ports.labels.help, submenu: [checkForUpdates] }]),
  ];
}
