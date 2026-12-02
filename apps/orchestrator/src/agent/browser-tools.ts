import { tool } from './tool-contract.js';
import { NativeToolInputs } from '@crewaid/shared';

import type { BrowserPage } from './browser-page.js';
import { SEAT_BUILTIN, OBSERVING_BUILTIN } from './tool-registry.js';
import type { RegisteredTool, ToolContext } from './tool-registry.js';

/**
 * The browser built-ins.
 *
 * They take the page from the TURN's context rather than holding one, and
 * they take it inside `execute` rather than when they are built. That is what
 * keeps the promise: registering these costs nothing, a turn that
 * only answers never calls `context.browser`, and no desktop is started for
 * a bot that was asked a question.
 *
 * Failures return plain text rather than throwing so the model can read the
 * page again and recover cleanly instead of receiving a developer stack trace.
 */

/** The message a tool gives the model when it could not do the thing. */
function failure(action: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `${action} failed: ${detail}`;
}

async function appendReadAfter(
  context: ToolContext,
  page: BrowserPage,
  summary: string,
  readAfter: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (readAfter !== true) return summary;
  const observed = context.seat?.beginObservation();
  const snapshot = await page.read(signal);
  observed?.();
  return `${summary}\n${snapshot === '' ? 'the page is empty' : snapshot}`;
}

export function browserTools(): RegisteredTool[] {
  return [
    {
      name: 'browser_navigate',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Open a URL in the bot browser and wait for it to load. Returns the URL landed on; ' +
            'pass readAfter: true to also return a fresh browser_read snapshot in one call.',
          inputSchema: NativeToolInputs.browser_navigate,
          execute: async ({ url, readAfter }, options) => {
            // Validated here rather than in the schema so the model is TOLD what
            // was wrong and can fix it, instead of the SDK rejecting the call
            // with a schema error it did not see coming.
            let parsed: URL;
            try {
              parsed = new URL(url);
            } catch {
              return failure(
                'navigate',
                new Error(`${JSON.stringify(url)} is not an absolute URL`),
              );
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              return failure('navigate', new Error(`${parsed.protocol} is not a browsable scheme`));
            }
            try {
              const page = await context.browser();
              const landed = await page.navigate(parsed.toString(), options.abortSignal);
              return await appendReadAfter(
                context,
                page,
                `navigated to ${landed.url}`,
                readAfter,
                options.abortSignal,
              );
            } catch (error) {
              return failure('navigate', error);
            }
          },
        }),
    },
    {
      name: 'browser_read',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Read the current page as its accessibility tree — roles and names, not HTML. ' +
            'Copy a [ref=...] reference from this snapshot for browser_click, browser_type, or browser_select. ' +
            'Use interactiveOnly: true, selector, or startLine to focus or paginate large pages.',
          inputSchema: NativeToolInputs.browser_read,
          execute: async (input, options) => {
            try {
              const observed = context.seat?.beginObservation();
              const hasOpts =
                input.selector !== undefined ||
                input.startLine !== undefined ||
                input.interactiveOnly !== undefined;
              const page = await context.browser();
              const text = hasOpts
                ? await page.read(options.abortSignal, input)
                : await page.read(options.abortSignal);
              observed?.();
              return text === '' ? 'the page is empty' : text;
            } catch (error) {
              return failure('read', error);
            }
          },
        }),
    },
    {
      name: 'browser_click',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Click an observed element reference from the latest browser_read snapshot. ' +
            'Pass readAfter: true to also return a fresh snapshot.',
          inputSchema: NativeToolInputs.browser_click,
          execute: async ({ reference, readAfter }, options) => {
            try {
              const page = await context.browser();
              await page.click(reference, options.abortSignal);
              return await appendReadAfter(
                context,
                page,
                `clicked ${reference}`,
                readAfter,
                options.abortSignal,
              );
            } catch (error) {
              return failure('click', error);
            }
          },
        }),
    },
    {
      name: 'browser_type',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Fill an editable element reference from the latest browser_read snapshot. ' +
            'Does not submit; click the submit control or call browser_press_key("Enter") afterwards.',
          inputSchema: NativeToolInputs.browser_type,
          execute: async ({ reference, text, readAfter }, options) => {
            try {
              const page = await context.browser();
              await page.type(reference, text, options.abortSignal);
              // The text is NOT echoed: it can be a password the operator typed
              // into a form the bot is filling, and a tool result is persisted
              // verbatim into the transcript.
              return await appendReadAfter(
                context,
                page,
                `typed ${text.length} characters into ${reference}`,
                readAfter,
                options.abortSignal,
              );
            } catch (error) {
              return failure('type', error);
            }
          },
        }),
    },
    {
      name: 'browser_scroll',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description: 'Scroll the browser viewport or a referenced container in a direction.',
          inputSchema: NativeToolInputs.browser_scroll,
          execute: async (input, options) => {
            try {
              const page = await context.browser();
              if (page.scroll === undefined) return 'scroll failed: unsupported by browser driver';
              await page.scroll(input, options.abortSignal);
              return `scrolled ${input.direction}${input.reference === undefined ? '' : ` on ${input.reference}`}`;
            } catch (error) {
              return failure('scroll', error);
            }
          },
        }),
    },
    {
      name: 'browser_press_key',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Press a key or keyboard shortcut (e.g. "Enter", "Escape", "Tab") in the browser, optionally focusing a reference first.',
          inputSchema: NativeToolInputs.browser_press_key,
          execute: async ({ key, reference }, options) => {
            try {
              const page = await context.browser();
              if (page.pressKey === undefined)
                return 'press_key failed: unsupported by browser driver';
              await page.pressKey(key, reference, options.abortSignal);
              return `pressed ${key}${reference === undefined ? '' : ` on ${reference}`}`;
            } catch (error) {
              return failure('press_key', error);
            }
          },
        }),
    },
    {
      name: 'browser_wait',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Wait up to 15s for visible text, a CSS selector, or a fixed millisecond delay in the browser.',
          inputSchema: NativeToolInputs.browser_wait,
          execute: async (input, options) => {
            try {
              const page = await context.browser();
              if (page.wait === undefined) return 'wait failed: unsupported by browser driver';
              return await page.wait(input, options.abortSignal);
            } catch (error) {
              return failure('wait', error);
            }
          },
        }),
    },
    {
      name: 'browser_select',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Select an option by value or visible label in a <select> element from the latest browser_read snapshot.',
          inputSchema: NativeToolInputs.browser_select,
          execute: async ({ reference, value }: { reference: string; value: string }, options) => {
            try {
              const page = await context.browser();
              if (page.select === undefined) return 'select failed: unsupported by browser driver';
              const selected = await page.select(reference, value, options.abortSignal);
              return `selected ${JSON.stringify(selected)} in ${reference}`;
            } catch (error) {
              return failure('select', error);
            }
          },
        }),
    },
    {
      name: 'browser_tabs',
      behavior: SEAT_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description: 'List, switch to, or close tabs in the bot browser.',
          inputSchema: NativeToolInputs.browser_tabs,
          execute: async (input, options) => {
            try {
              const page = await context.browser();
              if (page.tabs === undefined) return 'tabs failed: unsupported by browser driver';
              const tabs = await page.tabs(input, options.abortSignal);
              return tabs
                .map(
                  (tab) =>
                    `[${String(tab.index)}]${tab.active ? ' *' : ''} ${tab.title || '(untitled)'} — ${tab.url}`,
                )
                .join('\n');
            } catch (error) {
              return failure('tabs', error);
            }
          },
        }),
    },
  ];
}
