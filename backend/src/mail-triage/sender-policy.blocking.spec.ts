import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import {
  aggregateInboundProcessing,
  inboundProcessingNote,
  inboundWorkspaceProcessingNote,
} from '../common/workspace/feature-flags';
import { SenderPolicyService } from './sender-policy.service';

/**
 * The workspace-wide processing state the sender-policy surface reports:
 * hermetic (no DB) — the pure aggregation, the exact off/partial copy, and the
 * service's resolve-then-aggregate path over a fake transaction. The governed
 * visibility itself is resolveMailboxScope's job (its own specs); here the
 * ungoverned caller sees every mailbox of the workspace.
 */
describe('aggregateInboundProcessing (the pure aggregation)', () => {
  it('no visible mailboxes is off', () => {
    expect(aggregateInboundProcessing([])).toBe('off');
  });

  it('all on is on, all off is off, mixed is partial', () => {
    expect(aggregateInboundProcessing(['on', 'on'])).toBe('on');
    expect(aggregateInboundProcessing(['off', 'off'])).toBe('off');
    expect(aggregateInboundProcessing(['on', 'off'])).toBe('partial');
    expect(aggregateInboundProcessing(['off', 'on', 'off'])).toBe('partial');
  });
});

describe('inboundWorkspaceProcessingNote (the exact copy)', () => {
  it('off and partial carry their sentences; on is empty', () => {
    expect(inboundWorkspaceProcessingNote('off')).toBe(
      'This list is saved. It does not run at the moment for the mailboxes you can see.',
    );
    expect(inboundWorkspaceProcessingNote('partial')).toBe(
      'This list is saved. It does not run at the moment for some of the mailboxes you can see.',
    );
    expect(inboundWorkspaceProcessingNote('on')).toBe('');
  });
});

describe('the three processing sentences (one copy, backend plus both dialogs)', () => {
  // The dialogs' copies live in TSX files this project does not compile, so
  // the drift guard reads them as text and takes ONLY the string each surface
  // really returns or assigns (not any other text in the file): the string
  // assigned to PROCESSING_OFF_TEXT in RulesDialog.tsx, and the two branches
  // senderListNoticeText returns in SendersDialog.tsx.
  const rulesDialogSrc = readFileSync(
    path.join(__dirname, '../../../frontend/components/mail/RulesDialog.tsx'),
    'utf8',
  );
  const sendersDialogSrc = readFileSync(
    path.join(__dirname, '../../../frontend/components/mail/SendersDialog.tsx'),
    'utf8',
  );

  /** The string literal assigned to `export const <name>` in the source. */
  function assignedTo(src: string, constName: string): string {
    const m = src.match(new RegExp(`export const ${constName}\\s*=\\s*'([^']*)'`));
    if (!m) throw new Error(`no string assigned to ${constName}`);
    return m[1];
  }

  /** The two string literals the `return state === 'off' ? A : B` in the function returns. */
  function returnedBranches(src: string, fnName: string): [string, string] {
    const m = src.match(
      new RegExp(
        `export function ${fnName}\\([\\s\\S]*?return state === 'off'\\s*\\?\\s*'([^']*)'\\s*:\\s*'([^']*)'`,
      ),
    );
    if (!m) throw new Error(`no returned sentences found in ${fnName}`);
    return [m[1], m[2]];
  }

  it('the dialog copies are byte-identical to the backend notes (all three sentences)', () => {
    expect(assignedTo(rulesDialogSrc, 'PROCESSING_OFF_TEXT')).toBe(inboundProcessingNote('off'));
    const [offCopy, partialCopy] = returnedBranches(sendersDialogSrc, 'senderListNoticeText');
    expect(offCopy).toBe(inboundWorkspaceProcessingNote('off'));
    expect(partialCopy).toBe(inboundWorkspaceProcessingNote('partial'));
  });
});

describe('SenderPolicyService.blockingProcessing (the workspace-wide state)', () => {
  type Row = { id: string; provider: string; active?: boolean; waiting?: boolean };

  function make(rows: Row[], engine: 'james' | 'stalwart' = 'james') {
    // Rows are active by default (an omitted flag reads true, like the schema);
    // waiting stamps needsReconnectAt (the sweep skips such a mailbox).
    const mailboxRows = rows.map((r) => ({
      ...r,
      active: r.active ?? true,
      needsReconnectAt: r.waiting ? new Date('2026-12-20T00:00:00.000Z') : null,
    }));
    // One double answers BOTH the scope resolver's id query and the service's
    // provider query: an `id: { in }` where narrows, otherwise every row.
    const findMany = jest.fn(async ({ where }: { where: Record<string, any> }) =>
      where.id?.in
        ? mailboxRows.filter((r) => (where.id.in as string[]).includes(r.id))
        : mailboxRows,
    );
    const tx = { mailboxAccount: { findMany } };
    // No membership/user on the double: the caller is ungoverned, so the
    // scope covers every mailbox of the workspace.
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uc: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const stalwart = { name: engine } as unknown as StalwartPort;
    const svc = new SenderPolicyService(prisma, stalwart);
    return { svc, findMany };
  }

  it('James engine + master on: all-sovereign is on, a mixed workspace is partial', async () => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    try {
      const all = make([
        { id: 'm1', provider: 'stalwart' },
        { id: 'm2', provider: 'stalwart' },
      ]);
      expect(await all.svc.blockingProcessing('ws-1', 'uc-1')).toBe('on');

      const mixed = make([
        { id: 'm1', provider: 'stalwart' },
        { id: 'm2', provider: 'external_imap' },
      ]);
      expect(await mixed.svc.blockingProcessing('ws-1', 'uc-1')).toBe('partial');
    } finally {
      delete process.env.INBOUND_WATCHER_ENABLED;
    }
  });

  it('a sovereign workspace reads off under the legacy engine, and off with the master off', async () => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    try {
      // The legacy Stalwart engine has no inbound poll: only James polls.
      const legacy = make([{ id: 'm1', provider: 'stalwart' }], 'stalwart');
      expect(await legacy.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
    } finally {
      delete process.env.INBOUND_WATCHER_ENABLED;
    }

    // Master switch off (the default): even on James nothing runs.
    const dormant = make([{ id: 'm1', provider: 'stalwart' }]);
    expect(await dormant.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
  });

  it('an external OAuth mailbox still needs the external switch, on any engine', async () => {
    const savedMaster = process.env.INBOUND_WATCHER_ENABLED;
    const savedExternal = process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
    try {
      process.env.INBOUND_WATCHER_ENABLED = 'true';
      process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
      const both = make([{ id: 'm1', provider: 'gmail' }]);
      expect(await both.svc.blockingProcessing('ws-1', 'uc-1')).toBe('on');

      process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'false';
      const externalOff = make([{ id: 'm1', provider: 'gmail' }]);
      expect(await externalOff.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
    } finally {
      if (savedMaster === undefined) delete process.env.INBOUND_WATCHER_ENABLED;
      else process.env.INBOUND_WATCHER_ENABLED = savedMaster;
      if (savedExternal === undefined) delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
      else process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = savedExternal;
    }
  });

  it('a workspace with no visible mailboxes is off', async () => {
    const empty = make([]);
    expect(await empty.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
  });

  it('inactive mailboxes are out of the count: the watcher never polls them', async () => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    try {
      // One running mailbox plus one inactive one: the inactive mailbox
      // receives nothing, so it must not turn the workspace 'on' into
      // 'partial'.
      const mixed = make([
        { id: 'm1', provider: 'stalwart', active: true },
        { id: 'm2', provider: 'stalwart', active: false },
      ]);
      expect(await mixed.svc.blockingProcessing('ws-1', 'uc-1')).toBe('on');

      // A workspace whose mailboxes are all inactive reports 'off' (there is
      // nothing the watcher could poll in it).
      const onlyInactive = make([
        { id: 'm1', provider: 'stalwart', active: false },
        { id: 'm2', provider: 'gmail', active: false },
      ]);
      expect(await onlyInactive.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
    } finally {
      delete process.env.INBOUND_WATCHER_ENABLED;
    }
  });

  it('a mailbox waiting for a new sign-in counts as off: it still receives mail the app is not reading', async () => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    try {
      // One running mailbox plus one stamped one: the stamped mailbox keeps
      // the workspace 'partial' (it is not left out like an inactive one).
      const mixed = make([
        { id: 'm1', provider: 'stalwart' },
        { id: 'm2', provider: 'gmail', waiting: true },
      ]);
      expect(await mixed.svc.blockingProcessing('ws-1', 'uc-1')).toBe('partial');

      // A workspace whose mailboxes all wait for a sign-in reports 'off'.
      const onlyWaiting = make([
        { id: 'm1', provider: 'stalwart', waiting: true },
        { id: 'm2', provider: 'gmail', waiting: true },
      ]);
      expect(await onlyWaiting.svc.blockingProcessing('ws-1', 'uc-1')).toBe('off');
    } finally {
      delete process.env.INBOUND_WATCHER_ENABLED;
    }
  });
});
