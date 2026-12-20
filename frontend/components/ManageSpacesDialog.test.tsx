import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { SpaceView } from '@/lib/spacesApi';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let VisibilityField: typeof import('./ManageSpacesDialog').VisibilityField;
let isPersonalClaimBlocked: typeof import('./ManageSpacesDialog').isPersonalClaimBlocked;
let spaceSaveErrorMessage: typeof import('./ManageSpacesDialog').spaceSaveErrorMessage;
let SPACE_CLAIM_DENIED_MESSAGE: typeof import('./ManageSpacesDialog').SPACE_CLAIM_DENIED_MESSAGE;

before(async () => {
  testing = await import('@testing-library/react');
  const mod = await import('./ManageSpacesDialog');
  VisibilityField = mod.VisibilityField;
  isPersonalClaimBlocked = mod.isPersonalClaimBlocked;
  spaceSaveErrorMessage = mod.spaceSaveErrorMessage;
  SPACE_CLAIM_DENIED_MESSAGE = mod.SPACE_CLAIM_DENIED_MESSAGE;
});

afterEach(() => testing.cleanup());

function space(overrides: Partial<SpaceView>): SpaceView {
  return {
    id: 'space-1',
    name: 'Support',
    visibility: 'team',
    color: null,
    icon: null,
    sort_order: 0,
    mailbox_ids: [],
    agent_ids: [],
    can_make_personal: true,
    ...overrides,
  };
}

describe('EO-SPACE-CLAIM-UI-1: the manage-spaces personal toggle', () => {
  it('shows the one-line reason and disables the picker on a TEAM space the caller may not claim', () => {
    const { getByLabelText, getByText } = testing.render(
      <VisibilityField visibility="team" onChange={() => assert.fail('must not change')} claimBlocked />,
    );
    const select = getByLabelText('Visibility') as HTMLSelectElement;
    assert.equal(select.disabled, true);
    assert.ok(getByText(SPACE_CLAIM_DENIED_MESSAGE));
    assert.equal(
      SPACE_CLAIM_DENIED_MESSAGE,
      'Only the space creator or a workspace admin can make a team space personal.',
    );
  });

  it('leaves the picker enabled with the normal hint when the caller may claim', () => {
    const { getByLabelText, queryByText } = testing.render(
      <VisibilityField visibility="team" onChange={() => undefined} claimBlocked={false} />,
    );
    assert.equal((getByLabelText('Visibility') as HTMLSelectElement).disabled, false);
    assert.ok(queryByText(SPACE_CLAIM_DENIED_MESSAGE) === null);
  });

  it('isPersonalClaimBlocked follows the flag: only a TEAM space with can_make_personal false', () => {
    assert.equal(isPersonalClaimBlocked(null), false);
    assert.equal(isPersonalClaimBlocked(space({ visibility: 'personal' })), false);
    assert.equal(isPersonalClaimBlocked(space({ visibility: 'team', can_make_personal: true })), false);
    assert.equal(isPersonalClaimBlocked(space({ visibility: 'team', can_make_personal: false })), true);
  });

  it('a late PATCH 403 maps to the same sentence, other errors stay verbatim', () => {
    assert.equal(spaceSaveErrorMessage({ status: 403, error: 'raw backend text' }, 'fallback'), SPACE_CLAIM_DENIED_MESSAGE);
    assert.equal(spaceSaveErrorMessage({ status: 400, error: 'One or more ids are invalid.' }, 'fallback'), 'One or more ids are invalid.');
    assert.equal(spaceSaveErrorMessage({}, 'Could not save the space.'), 'Could not save the space.');
  });
});
