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

  it('hides direct compose validation detail', () => {
    expect(() => service().normalizeComposeAttachments([badAttachment])).toThrow(
      'Invalid attachment.',
    );
  });

  it('hides initial document resolution validation detail', async () => {
    await expect(
      service().resolveComposeAttachmentDocuments({}, 'ws-1', null, [badAttachment]),
    ).rejects.toMatchObject({ message: 'Invalid attachment.' });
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
    await expect(
      service().resolveComposeAttachmentDocuments(tx, 'ws-1', { id: 'mailbox-1' }, [
        { documentId: 'doc-1' },
      ]),
    ).rejects.toMatchObject({ message: 'Invalid attachment.' });
  });
});
