import { EmailService } from './email.service';

describe('EmailService attachment error responses', () => {
  const sentinel = 'secret.example.com.html';
  const badAttachment = {
    filename: sentinel,
    content_type: 'text/html',
    content_base64: 'YQ==',
  };

  function service(): any {
    const instance = Object.create(EmailService.prototype) as any;
    instance.logger = { warn: jest.fn() };
    instance.mailProvider = { handles: () => false };
    return instance;
  }

  function expectCorrelatedFailure(error: unknown, warn: jest.Mock): void {
    const message = (error as Error).message;
    const ref = message.match(/^Invalid attachment\. \(ref ([0-9a-f]{8})\)$/)?.[1];
    expect(ref).toBeDefined();
    expect(message).not.toContain(sentinel);
    expect(warn.mock.calls[0][0]).toContain(ref);
    expect(warn.mock.calls[0][0]).toContain(sentinel);
  }

  it('hides direct compose validation detail', () => {
    const instance = service();
    try {
      instance.normalizeComposeAttachments([badAttachment]);
      throw new Error('expected validation failure');
    } catch (error) {
      expectCorrelatedFailure(error, instance.logger.warn);
    }
  });

  it('hides initial document resolution validation detail', async () => {
    const instance = service();
    const error = await instance.resolveComposeAttachmentDocuments({}, 'ws-1', null, [badAttachment]).catch((e: unknown) => e);
    expectCorrelatedFailure(error, instance.logger.warn);
  });

  it('hides resolved document validation detail', async () => {
    const tx = {
      outboundAttachment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'doc-1',
            filename: sentinel,
            mimeType: 'text/html',
            size: 1,
            bytes: Buffer.from('a'),
          },
        ]),
      },
    };
    const instance = service();
    const error = await instance.resolveComposeAttachmentDocuments(tx, 'ws-1', { id: 'mailbox-1' }, [
        { documentId: 'doc-1' },
      ]).catch((e: unknown) => e);
    expectCorrelatedFailure(error, instance.logger.warn);
  });
});
