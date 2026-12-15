import { parseArguments } from './erase-person';

describe('operator erase-person CLI', () => {
  it('defaults to dry-run', () => {
    expect(
      parseArguments([
        'erase-person',
        '--user',
        'fictional-person',
        '--workspace',
        'fictional-workspace',
      ]),
    ).toEqual({
      user: 'fictional-person',
      workspace: 'fictional-workspace',
      apply: false,
      allWorkspaces: false,
      holdCheck: undefined,
    });
  });
  it('recognizes only explicit apply and all-workspaces flags', () => {
    expect(
      parseArguments([
        'erase-person',
        '--user',
        'fictional-person',
        '--workspace',
        'fictional-workspace',
        '--apply',
        '--all-workspaces',
        '--hold-check',
        'none-found',
      ]),
    ).toMatchObject({ apply: true, allWorkspaces: true, holdCheck: 'none-found' });
  });
  it.each([
    ['erase-person', '--apply', '--apply'],
    ['erase-person', '--user'],
    ['erase-person', '--user', '--apply'],
    ['erase-person', '--apply=true'],
    ['erase-person', '--user', 'one', '--user', 'two'],
    ['other-command'],
  ])('refuses ambiguous arguments %j', (...args) => {
    expect(() => parseArguments(args)).toThrow();
  });
});
