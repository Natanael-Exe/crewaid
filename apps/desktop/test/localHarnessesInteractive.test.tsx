// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LocalHarnessesView,
  type LocalHarnessesViewProps,
} from '../src/renderer/settings/LocalHarnessesPane';

let container: HTMLDivElement;
let root: Root;

const show = (over: Partial<LocalHarnessesViewProps>) =>
  act(async () =>
    root.render(
      <LocalHarnessesView
        connectors={[]}
        desktopSupported
        serverUrl="https://crewaid.example.test"
        problem={null}
        issued={null}
        busyId={null}
        creating={false}
        onCreate={async () => true}
        onRotate={vi.fn()}
        onRemove={vi.fn()}
        onDismissIssued={vi.fn()}
        {...over}
      />,
    ),
  );
const button = (name: string) =>
  [...container.querySelectorAll('button')].find((one) => one.textContent?.trim() === name);
const press = (name: string) =>
  act(async () => {
    const found = button(name);
    if (found === undefined) throw new Error(`no button "${name}"`);
    found.click();
  });
const type = (id: string, value: string) =>
  act(async () => {
    const input = document.getElementById(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = () =>
  act(async () => {
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
const issued = (secret: string) => ({ connectorId: 'c1', connectorName: 'Laptop', secret });

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('LocalHarnessesView, used', () => {
  it('masks every new token, whatever was shown before it', async () => {
    await show({ issued: issued('crw_conn_first_secret_token') });
    await press('Show');
    expect(container.textContent).toContain('crw_conn_first_secret_token');
    await show({ issued: issued('crw_conn_second_secret_token') });
    expect(container.textContent).not.toContain('crw_conn_second_secret_token');
  });

  it('pairs the picked folder with what the form says', async () => {
    const onPairFolder = vi.fn(async () => true);
    const onPickFolder = vi.fn(async () => ({ directory: '/home/ada/app', name: 'app' }));
    await show({ onPairFolder, onPickFolder });
    await press('Connect a local folder');
    await type('pair-local-folder-name', '  ');
    await submit();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(onPairFolder).not.toHaveBeenCalled();

    await type('pair-local-folder-name', ' My app ');
    await submit();
    expect(onPairFolder).toHaveBeenCalledExactlyOnceWith({
      directory: '/home/ada/app',
      name: 'My app',
      reportMode: 'summary',
      confirmInApp: true,
    });
    expect(container.querySelector('[data-local-folder-pair-form]')).toBeNull();
  });

  it('keeps the name after a failed create, and closes the form after a good one', async () => {
    const onCreate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await show({ onCreate });
    await press('Connect another machine (CLI)');
    await type('new-local-connector-name', 'Server');
    await submit();
    expect((document.getElementById('new-local-connector-name') as HTMLInputElement).value).toBe(
      'Server',
    );
    await submit();
    expect(onCreate.mock.calls).toEqual([['Server'], ['Server']]);
    expect(document.getElementById('new-local-connector-name')).toBeNull();
  });
});
