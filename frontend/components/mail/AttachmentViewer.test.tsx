import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  NodeFilter: dom.window.NodeFilter,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle,
  // Radix dispatches CustomEvents through the jsdom document; it must see the
  // jsdom event classes, not Node's built-ins.
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

// jsdom has no object-URL store; the viewer only needs a stable URL string,
// and the test inspects the Blob handed to createObjectURL.
let objectUrlSeq = 0;
let lastObjectBlob: Blob | null = null;
(URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
  lastObjectBlob = b;
  return `blob:https://example.com/${++objectUrlSeq}`;
};
(URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;

let testing: typeof import('@testing-library/react');
let AttachmentViewer: typeof import('./AttachmentViewer').AttachmentViewer;
before(async () => {
  testing = await import('@testing-library/react');
  AttachmentViewer = (await import('./AttachmentViewer')).AttachmentViewer;
});

describe('AttachmentViewer preview iframe', () => {
  it('EO-PATH R2.1: PDF previews in a plain frame and the object blob is force-typed application/pdf', async () => {
    const { render, waitFor, cleanup } = testing;
    render(
      <AttachmentViewer
        attachment={{
          name: 'brief.pdf',
          type: 'application/pdf',
          size: 4,
          load: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
        }}
        onClose={() => undefined}
      />,
    );
    try {
      await waitFor(
        () => {
          const frame = document.querySelector('iframe');
          assert.ok(frame, 'preview iframe rendered');
          // EO-PATH R2.1: sandbox="" makes Chrome refuse its own PDF viewer
          // (measured: error page), so the frame must stay plain.
          assert.equal(frame.getAttribute('sandbox'), null);
          assert.match(frame.getAttribute('src') ?? '', /^blob:/);
          // Containment: the bytes are re-typed application/pdf, so the frame can
          // only ever show a PDF, never HTML scripting against this origin.
          assert.ok(lastObjectBlob, 'createObjectURL received a Blob');
          assert.equal(lastObjectBlob.type, 'application/pdf');
        },
        { timeout: 5_000 },
      );
    } finally {
      cleanup();
    }
  });
});
