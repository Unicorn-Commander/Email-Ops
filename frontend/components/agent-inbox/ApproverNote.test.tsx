import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://example.com",
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

// Testing Library reads document during import, after the DOM is installed.
let testing: typeof import("@testing-library/react");
let ApproverNoteBlock: typeof import("./ApproverNote").ApproverNoteBlock;
before(async () => {
  testing = await import("@testing-library/react");
  ApproverNoteBlock = (await import("./ApproverNote")).ApproverNoteBlock;
});

afterEach(() => testing.cleanup());

describe("ApproverNoteBlock (the approver-only note staged with a draft)", () => {
  it("renders the note as plain text under the fixed label", () => {
    const { screen } = testing;
    testing.render(
      <ApproverNoteBlock note={"Ship the renewal reminder to the two accounts on file."} />,
    );
    const section = screen.getByRole("region", { name: "Note for the approver (not sent)" });
    assert.ok(section);
    assert.match(section.textContent ?? "", /Note for the approver \(not sent\)/);
    assert.match(section.textContent ?? "", /Ship the renewal reminder to the two accounts on file\./);
  });

  it("renders an HTML payload as literal text: no element is ever created", () => {
    const payload = '<img src=x onerror=alert(1)><b>bold</b> plain note text';
    const { container } = testing.render(<ApproverNoteBlock note={payload} />);
    const screen = testing.screen;
    // The note is a text node: markup in it must show up escaped, never parsed.
    assert.equal(container.querySelector("img"), null);
    assert.equal(container.querySelector("b"), null);
    assert.ok(container.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;"));
    const section = screen.getByRole("region", { name: "Note for the approver (not sent)" });
    assert.ok((section.textContent ?? "").includes(payload));
  });
});
