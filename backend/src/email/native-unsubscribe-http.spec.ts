import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as https from 'node:https';
import {
  NativeUnsubscribeHttpClient,
  isPublicAddress,
  pinnedLookup,
} from './native-unsubscribe-http';

jest.mock('node:https', () => ({ request: jest.fn() }));
const requestMock = https.request as unknown as jest.Mock;

type Answer = Array<{ address: string; family: number }>;

/** The resolver seam: answers[0] on the first call, answers[1] on the next... */
class TestClient extends NativeUnsubscribeHttpClient {
  lookups = 0;
  constructor(private readonly answers: Answer[]) {
    super({ get: () => undefined } as never);
  }
  protected override lookupHost(): Promise<Answer> {
    const answer = this.answers[Math.min(this.lookups, this.answers.length - 1)] ?? [];
    this.lookups += 1;
    return Promise.resolve(answer);
  }
}

/** Fake https.request: replies `status`, or fails the way a refused dial does. */
function stubRequest(status: number) {
  requestMock.mockImplementation((options: any, onResponse: (res: any) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: jest.Mock; destroy: jest.Mock };
    req.destroy = jest.fn();
    req.end = jest.fn(() => {
      // Resolve the socket address exactly like net.connect would: via options.lookup.
      options.lookup(options.host, { all: true }, (err: Error | null) => {
        if (err) req.emit('error', err);
        else onResponse({ statusCode: status, destroy: jest.fn() });
      });
    });
    return req;
  });
}

function dialled(call = 0): Promise<Answer> {
  const options = requestMock.mock.calls[call][0];
  return new Promise((resolve, reject) =>
    options.lookup(options.host, { all: true }, (err: Error | null, list: Answer) =>
      err ? reject(err) : resolve(list),
    ),
  );
}

/**
 * EO166-R3-1: ONE address list for both one-click lanes. The Python twin
 * (cleaner-engine/tests/test_unsubscribe.py) reads the same file, so a range
 * that only one lane refuses fails a test instead of shipping.
 */
interface ParityRow {
  address: string;
  public: boolean;
  python_public?: boolean;
  note: string;
}
const parityRows = (
  JSON.parse(
    readFileSync(join(__dirname, '../../../test-fixtures/one-click-address-parity.json'), 'utf8'),
  ) as { addresses: ParityRow[] }
).addresses;

describe('native unsubscribe one-click: range table parity with the Python lane', () => {
  it.each(parityRows.map((row) => [row.address, row.public, row.note] as const))(
    'isPublicAddress(%s) = %s (%s)',
    (address, expected) => {
      expect(isPublicAddress(address)).toBe(expected);
    },
  );

  it('carries the gate list and the ranges the two lanes once disagreed on', () => {
    const listed = new Set(parityRows.map((row) => row.address));
    expect(parityRows.length).toBeGreaterThanOrEqual(40);
    for (const address of [
      '64:ff9b:1::a00:1',
      '64:ff9b:1::8.8.8.8',
      '3fff::1',
      '2001:2::1',
      '2001:10::1',
    ]) {
      expect(listed.has(address)).toBe(true);
    }
  });

  it('lets the Python lane differ only by being stricter', () => {
    for (const row of parityRows) {
      if (row.python_public === undefined) continue;
      expect(row.public).toBe(true);
      expect(row.python_public).toBe(false);
    }
  });
});

describe('native unsubscribe one-click: destination guard', () => {
  beforeEach(() => {
    requestMock.mockReset();
    stubRequest(200);
  });

  class FailingLookupClient extends NativeUnsubscribeHttpClient {
    constructor(private readonly lookupError: Error) {
      super({ get: () => undefined } as never);
    }
    protected override lookupHost(): Promise<Array<{ address: string; family: number }>> {
      return Promise.reject(this.lookupError);
    }
  }

  it('a lookup failure stores fixed text without the host or resolver error', async () => {
    const client = new FailingLookupClient(
      Object.assign(new Error('getaddrinfo ENOTFOUND unsubscribe.internal.example'), {
        code: 'ENOTFOUND',
      }),
    );
    const r = await client.postOneClick('https://unsubscribe.example/one-click');
    expect(r.accepted).toBe(false);
    expect(r.status).toBeNull();
    expect(r.detail).toBe('one-click URL host did not resolve');
    expect(r.detail).not.toContain('unsubscribe.internal.example');
    expect(r.detail).not.toContain('ENOTFOUND');
    expect(requestMock).not.toHaveBeenCalled();
  });

  /** The pinned POST fails the way a socket error does. */
  function stubRequestError(error: Error) {
    requestMock.mockReset();
    requestMock.mockImplementation(() => {
      const req = new EventEmitter() as EventEmitter & { end: jest.Mock; destroy: jest.Mock };
      req.destroy = jest.fn();
      req.end = jest.fn(() => req.emit('error', error));
      return req;
    });
  }

  it('a POST transport failure stores a fixed category without host or IP text', async () => {
    const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND list.example'), {
      code: 'ENOTFOUND',
    });
    stubRequestError(dnsError);
    const client = new TestClient([[{ address: '8.8.8.8', family: 4 }]]);
    const r = await client.postOneClick('https://list.example/u');
    expect(r.accepted).toBe(false);
    expect(r.status).toBeNull();
    expect(r.detail).toMatch(/name lookup failed/i);
    expect(r.detail).not.toContain('list.example');
  });

  it('a refused POST stores the refused category without the IP:port', async () => {
    stubRequestError(
      Object.assign(new Error('connect ECONNREFUSED 10.9.8.7:443'), { code: 'ECONNREFUSED' }),
    );
    const client = new TestClient([[{ address: '8.8.8.8', family: 4 }]]);
    const r = await client.postOneClick('https://list.example/u');
    expect(r.accepted).toBe(false);
    expect(r.detail).toMatch(/refused/i);
    expect(r.detail).not.toContain('10.9.8.7');
  });

  it.each([
    ['10.1.2.3', false],
    ['172.16.0.9', false],
    ['172.32.0.1', true],
    ['192.168.1.1', false],
    ['127.0.0.1', false],
    ['0.0.0.0', false],
    ['169.254.169.254', false],
    ['100.64.0.7', false],
    ['100.128.0.1', true],
    ['192.0.0.1', false],
    ['192.0.2.7', false],
    ['198.18.0.1', false],
    ['198.51.100.7', false],
    ['203.0.113.7', false],
    ['224.0.0.1', false],
    ['240.0.0.1', false],
    ['255.255.255.255', false],
    ['8.8.8.8', true],
    ['::', false],
    ['::1', false],
    ['::7f00:1', false],
    ['fd12::1', false],
    ['fc00::1', false],
    ['fe80::1', false],
    ['fe80::1%eth0', false],
    ['fec0::1', false],
    ['ff02::1', false],
    ['::ffff:10.0.0.1', false],
    ['::ffff:7f00:1', false],
    ['::ffff:a9fe:a9fe', false],
    ['0:0:0:0:0:FFFF:7F00:0001', false],
    ['::ffff:0:7f00:1', false],
    ['::ffff:0:808:808', false],
    ['64:ff9b::7f00:1', false],
    ['64:ff9b::a9fe:a9fe', false],
    ['2002:7f00:1::', false],
    ['2002:a9fe:a9fe::1', false],
    ['2001:0:1::1', false],
    ['2001:db8::1', false],
    ['::ffff:8.8.8.8', true],
    ['::ffff:808:808', true],
    ['64:ff9b::808:808', true],
    ['2002:808:808::1', true],
    ['2606:4700::1', true],
    ['not-an-ip', false],
    ['', false],
  ])('isPublicAddress(%s) = %s', (ip, expected) => {
    expect(isPublicAddress(ip)).toBe(expected);
  });

  it('refuses a hostname that resolves to a private address and never connects', async () => {
    const client = new TestClient([[{ address: '10.0.0.5', family: 4 }]]);
    const r = await client.postOneClick('https://unsubscribe.example.com/one-click');
    expect(r.accepted).toBe(false);
    expect(r.detail).toContain('not public');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('refuses a host when ANY of its addresses is private', async () => {
    const client = new TestClient([
      [
        { address: '8.8.8.8', family: 4 },
        { address: '::ffff:a9fe:a9fe', family: 6 },
      ],
    ]);
    const r = await client.postOneClick('https://unsubscribe.example.com/one-click');
    expect(r.accepted).toBe(false);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://127.0.0.1/u',
    'https://[::1]/u',
    'https://169.254.169.254/latest',
    'https://192.0.0.1/u',
    'https://localhost/u',
    'https://[::ffff:127.0.0.1]/u', // WHATWG URL rewrites this to ::ffff:7f00:1
    'https://[::ffff:7f00:1]/u',
    'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'https://[64:ff9b::7f00:1]/u',
    'https://[::7f00:1]/u',
    'https://[::ffff:0:7f00:1]/u',
    'https://[2002:7f00:1::]/u',
    'https://2130706433/u', // decimal 127.0.0.1
    'https://0x7f.1/u',
  ])('refuses the literal host in %s and never connects', async (url) => {
    const client = new TestClient([[]]);
    const r = await client.postOneClick(url);
    expect(r.accepted).toBe(false);
    expect(r.detail).toContain('not public');
    expect(client.lookups).toBe(0);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('posts to a public host over a connection pinned to the checked address', async () => {
    const client = new TestClient([[{ address: '8.8.8.8', family: 4 }]]);
    const r = await client.postOneClick('https://Unsubscribe.Example.com:8443/one-click?t=abc');
    expect(r).toMatchObject({ accepted: true, status: 200 });
    expect(requestMock).toHaveBeenCalledTimes(1);
    const options = requestMock.mock.calls[0][0];
    // The request keeps the NAME (Host header, SNI, certificate validation)...
    expect(options).toMatchObject({
      protocol: 'https:',
      host: 'unsubscribe.example.com',
      port: 8443,
      path: '/one-click?t=abc',
      method: 'POST',
      agent: false,
      rejectUnauthorized: true,
    });
    expect(options.servername).toBeUndefined();
    expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    // ...while the socket can only dial the checked address.
    expect(await dialled()).toEqual([{ address: '8.8.8.8', family: 4 }]);
  });

  it('DNS rebinding: a resolver that answers public then private is never asked twice', async () => {
    const client = new TestClient([
      [{ address: '8.8.8.8', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
    ]);
    const r = await client.postOneClick('https://rebind.example.com/u');
    expect(r.accepted).toBe(true);
    // One resolution only; the connect-time lookup is the pin, not the resolver.
    expect(client.lookups).toBe(1);
    expect(await dialled()).toEqual([{ address: '8.8.8.8', family: 4 }]);
    expect(client.lookups).toBe(1);
  });

  it('DNS rebinding: a private address at connect time is refused by the pin', async () => {
    // A client whose check is bypassed still cannot dial a private address.
    class Rebound extends TestClient {
      protected override pinnedPost(url: URL): Promise<number> {
        return super.pinnedPost(url, { address: '169.254.169.254', family: 4 });
      }
    }
    const client = new Rebound([[{ address: '8.8.8.8', family: 4 }]]);
    const r = await client.postOneClick('https://rebind.example.com/u');
    expect(r.accepted).toBe(false);
    expect(r.status).toBeNull();
    expect(r.detail).toContain('not public');
  });

  it('pinnedLookup answers only the pinned address in both callback shapes', () => {
    const single = jest.fn();
    pinnedLookup('8.8.8.8', 4)('other.example.com', {}, single);
    expect(single).toHaveBeenCalledWith(null, '8.8.8.8', 4);
    const legacy = jest.fn();
    pinnedLookup('2606:4700::1', 6)('other.example.com', legacy);
    expect(legacy).toHaveBeenCalledWith(null, '2606:4700::1', 6);
    const refused = jest.fn();
    pinnedLookup('::ffff:7f00:1', 6)('other.example.com', { all: true }, refused);
    expect(refused.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('does not follow a redirect: one request, 3xx reported as accepted', async () => {
    stubRequest(302);
    const client = new TestClient([[{ address: '8.8.8.8', family: 4 }]]);
    const r = await client.postOneClick('https://unsubscribe.example.com/u');
    expect(r).toMatchObject({ accepted: true, status: 302 });
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('reports a 4xx/5xx as rejected and refuses plain http', async () => {
    stubRequest(500);
    const client = new TestClient([[{ address: '8.8.8.8', family: 4 }]]);
    expect(await client.postOneClick('https://unsubscribe.example.com/u')).toMatchObject({
      accepted: false,
      status: 500,
    });
    requestMock.mockClear();
    const plain = await client.postOneClick('http://unsubscribe.example.com/u');
    expect(plain.accepted).toBe(false);
    expect(requestMock).not.toHaveBeenCalled();
  });
});
