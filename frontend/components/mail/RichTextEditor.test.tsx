import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let RichTextEditor: typeof import('./RichTextEditor').RichTextEditor;
before(async () => {
  testing = await import('@testing-library/react');
  RichTextEditor = (await import('./RichTextEditor')).RichTextEditor;
});

afterEach(() => testing.cleanup());

/**
 * Render the editor, stub window.prompt (the Link control's input) and
 * document.execCommand (jsdom does not implement it), then click Link and
 * report which createLink calls the editor attempted.
 */
function clickLink(promptValue: string | null): { calls: [string, string | undefined][]; editor: HTMLDivElement } {
  const { fireEvent, render } = testing;
  testing.cleanup(); // a previous clickLink render may still be in the shared jsdom body
  const calls: [string, string | undefined][] = [];
  dom.window.prompt = () => promptValue;
  dom.window.document.execCommand = (cmd: string, _ui: boolean, arg?: string) => {
    calls.push([cmd, arg]);
    return true;
  };
  const view = render(<RichTextEditor value="" onChange={() => undefined} />);
  const editor = view.container.querySelector('.rich-editor') as HTMLDivElement;
  assert.ok(editor, 'the contentEditable surface rendered');
  fireEvent.click(view.getByRole('button', { name: 'Link' }));
  return { calls, editor };
}

describe('RichTextEditor Link control (EO-XSS-3)', () => {
  it('a javascript: prompt creates NO anchor (no createLink at all)', () => {
    const { calls, editor } = clickLink('javascript:alert(1)');
    assert.equal(calls.filter(([cmd]) => cmd === 'createLink').length, 0);
    assert.equal(editor.querySelector('a'), null);
  });

  it('a data: prompt and a protocol-relative prompt are also refused', () => {
    for (const bad of ['data:text/html,<script>alert(1)</script>', '//evil.example/x', 'vbscript:msgbox(1)']) {
      const { calls } = clickLink(bad);
      assert.equal(calls.filter(([cmd]) => cmd === 'createLink').length, 0, `refused: ${bad}`);
    }
  });

  it('https://example.com (and a case/whitespace variant) DO create the link', () => {
    const { calls } = clickLink('https://example.com');
    assert.deepEqual(calls, [['createLink', 'https://example.com']]);

    const again = clickLink('  HTTP://EXAMPLE.COM  ');
    assert.deepEqual(again.calls, [['createLink', 'HTTP://EXAMPLE.COM']]);
  });

  it('a mailto: prompt creates the link', () => {
    const { calls } = clickLink('mailto:alice@example.com');
    assert.deepEqual(calls, [['createLink', 'mailto:alice@example.com']]);
  });

  it('a blank prompt does nothing', () => {
    for (const blank of [null, '', '   ']) {
      const { calls } = clickLink(blank);
      assert.equal(calls.length, 0, `no-op for ${JSON.stringify(blank)}`);
    }
  });
});
