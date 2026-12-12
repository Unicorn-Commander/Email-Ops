import { EmailService } from './email.service';
import { attachmentDownloadMaxBytes } from './compose-attachments';

/**
 * EO-PATH R4.1: the DOWNLOAD cap (EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES,
 * default 50 MiB) must be honoured on EVERY provider lane of
 * EmailService.downloadAttachment. The external (Gmail/Graph/IMAP) lane has
 * no size metadata to precheck, so the fetched part is measured against the
 * cap and an over-cap answer takes the same `tooBig` shape as the sovereign
 * lane (empty data + real size) - the mail route maps it to 413, the MCP tool
 * to its capped error, and neither serves the bytes.
 */
describe('EmailService attachment download cap, external lane (EO-PATH R4.1)', () => {
  function makeService(partBytes: number) {
    const downloadAttachment = jest.fn().mockResolvedValue({
      data: Buffer.alloc(partBytes, 0x41),
      contentType: 'application/zip',
      filename: 'big.zip',
    });
    const mailProvider = { handles: () => true, downloadAttachment };
    const service = new EmailService({} as never, {} as never, {} as never, mailProvider as never);
    (service as unknown as { resolveMailboxForCaller: unknown }).resolveMailboxForCaller =
      jest.fn().mockResolvedValue({ emailAddress: 'aaron@example.test' });
    return { service, downloadAttachment };
  }

  it('refuses an over-cap external part with tooBig + size and empty data', async () => {
    const { service } = makeService(2048);
    const blob = await service.downloadAttachment(
      'ws-1',
      'uid-1',
      'mb-1',
      'msg-1::att-2',
      1024,
    );
    expect(blob?.tooBig).toBe(true);
    expect(blob?.size).toBe(2048);
    expect(blob?.data.length).toBe(0);
  });

  it('passes an under-cap external part through untouched', async () => {
    const { service } = makeService(2048);
    const blob = await service.downloadAttachment(
      'ws-1',
      'uid-1',
      'mb-1',
      'msg-1::att-2',
      4096,
    );
    expect(blob?.tooBig).toBeUndefined();
    expect(blob?.data.length).toBe(2048);
    expect(blob?.contentType).toBe('application/zip');
  });

  it('the default download cap is separate from (and above) the 10 MiB compose cap', () => {
    expect(attachmentDownloadMaxBytes()).toBe(50 * 1024 * 1024);
  });
});
