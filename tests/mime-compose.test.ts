import { describe, expect, it } from 'vitest';
import { buildMime } from '../src/adapters/mime.js';
import { parseRawMime } from '../src/adapters/rawMessage.js';
import { buildPreparedOutbound, preparedMessageId } from '../src/adapters/compose.js';
import { sanitizeHtml } from '../src/core/html.js';
import type { AccountConfig, RawMessageDetail } from '../src/core/types.js';

const account: AccountConfig = {
  id: 'acc_test',
  provider: 'graph',
  email: 'me@example.com',
  displayName: 'Me',
  sendPolicy: 'host',
  credentialRef: 'account:acc_test',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const source: RawMessageDetail = {
  ref: 'src-1',
  threadRef: 'thr-1',
  folderRef: 'inbox',
  subject: 'Quarterly report',
  from: [{ name: 'Alice', email: 'alice@example.org' }],
  to: [{ email: 'me@example.com' }, { email: 'bob@example.org' }],
  cc: [{ email: 'carol@example.org' }, { email: 'me@example.com' }],
  date: '2026-12-01T08:00:00.000Z',
  snippet: 'Numbers attached',
  bodyText: 'Please review the numbers.',
  attachments: [],
  rfcMessageId: '<source@example.org>',
  references: ['<root@example.org>'],
};

describe('MIME building', () => {
  it('keeps Bcc only when requested and preserves envelope fields', async () => {
    const message = {
      from: { name: 'Me', email: 'me@example.com' },
      to: [{ email: 'alice@example.org' }],
      cc: [{ email: 'bob@example.org' }],
      bcc: [{ email: 'secret@example.org' }],
      subject: 'Hello',
      text: 'Body text',
      messageId: '<fixed@example.com>',
      inReplyTo: '<source@example.org>',
      references: ['<root@example.org>', '<source@example.org>'],
    };
    const draftRaw = await buildMime(message, { keepBcc: true });
    expect(draftRaw.toString('utf8')).toMatch(/^Bcc: secret@example\.org/m);
    const parsedDraft = await parseRawMime(draftRaw);
    expect(parsedDraft.bcc.map((addr) => addr.email)).toEqual(['secret@example.org']);
    expect(parsedDraft.inReplyTo).toBe('<source@example.org>');
    expect(parsedDraft.references).toEqual(['<root@example.org>', '<source@example.org>']);
    expect(parsedDraft.messageId).toBe('<fixed@example.com>');

    const sendRaw = await buildMime(message, { keepBcc: false });
    expect(sendRaw.toString('utf8')).not.toMatch(/^Bcc:/m);
    const parsedSend = await parseRawMime(sendRaw);
    expect(parsedSend.bcc).toEqual([]);
    expect(parsedSend.to.map((addr) => addr.email)).toEqual(['alice@example.org']);
  });

  it('includes attachments with decoded content', async () => {
    const raw = await buildMime({
      from: { email: 'me@example.com' },
      to: [{ email: 'alice@example.org' }],
      subject: 'Files',
      text: 'See attached',
      attachments: [
        {
          filename: 'note.txt',
          contentType: 'text/plain',
          size: 5,
          contentBase64: Buffer.from('hello').toString('base64'),
        },
      ],
      messageId: '<attach@example.com>',
    });
    const parsed = await parseRawMime(raw);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe('note.txt');
    expect(parsed.attachments[0]?.content.toString('utf8')).toBe('hello');
  });
});

describe('compose preparation', () => {
  it('derives reply recipients, subject and threading from the source', () => {
    const prepared = buildPreparedOutbound({
      account,
      input: { mode: 'reply', sourceRef: 'src-1', bodyText: 'Thanks' },
      source,
      originalAttachments: [],
      maxAttachmentBytes: 1024 * 1024,
    });
    expect(prepared.to.map((addr) => addr.email)).toEqual(['alice@example.org']);
    expect(prepared.cc).toEqual([]);
    expect(prepared.subject).toBe('Re: Quarterly report');
    expect(prepared.bodyText).toContain('Thanks');
    expect(prepared.bodyText).toContain('Please review the numbers.');
    expect(prepared.providerData?.sourceRef).toBe('src-1');
    expect(prepared.providerData?.sourceMessageId).toBe('<source@example.org>');
    expect(preparedMessageId(prepared)).toMatch(/^<[0-9a-f-]+@example\.com>$/);
  });

  it('derives reply_all recipients excluding self and duplicates', () => {
    const prepared = buildPreparedOutbound({
      account,
      input: { mode: 'reply_all', sourceRef: 'src-1', bodyText: 'All', cc: ['dave@example.org'] },
      source,
      originalAttachments: [],
      maxAttachmentBytes: 1024 * 1024,
    });
    expect(prepared.to.map((addr) => addr.email)).toEqual(['alice@example.org']);
    expect(prepared.cc.map((addr) => addr.email)).toEqual(['bob@example.org', 'carol@example.org', 'dave@example.org']);
  });

  it('derives forward subject and requires recipients', () => {
    expect(() =>
      buildPreparedOutbound({
        account,
        input: { mode: 'forward', sourceRef: 'src-1', bodyText: 'FYI' },
        source,
        originalAttachments: [],
        maxAttachmentBytes: 1024 * 1024,
      }),
    ).toThrow(/forward requires/);
    const prepared = buildPreparedOutbound({
      account,
      input: { mode: 'forward', sourceRef: 'src-1', to: ['dave@example.org'], subject: 'Ignored', bodyText: 'FYI' },
      source,
      originalAttachments: [],
      maxAttachmentBytes: 1024 * 1024,
    });
    expect(prepared.subject).toBe('Fwd: Quarterly report');
    expect(prepared.to.map((addr) => addr.email)).toEqual(['dave@example.org']);
  });

  it('rejects include_original_attachments outside forward and enforces attachment budget', () => {
    expect(() =>
      buildPreparedOutbound({
        account,
        input: { mode: 'new', to: ['a@example.org'], bodyText: 'x', includeOriginalAttachments: true },
        source: null,
        originalAttachments: [],
        maxAttachmentBytes: 100,
      }),
    ).toThrow(/only supported for mode "forward"/);

    expect(() =>
      buildPreparedOutbound({
        account,
        input: {
          mode: 'new',
          to: ['a@example.org'],
          bodyText: 'x',
          inlineAttachments: [
            { filename: 'big.bin', contentType: 'application/octet-stream', size: 101, contentBase64: 'AA==' },
          ],
        },
        source: null,
        originalAttachments: [],
        maxAttachmentBytes: 100,
      }),
    ).toThrow(/exceed/);
  });

  it('sanitizes HTML and appends quoted source HTML safely', () => {
    const prepared = buildPreparedOutbound({
      account,
      input: {
        mode: 'reply',
        sourceRef: 'src-1',
        bodyText: 'See below',
        bodyHtml: '<p onclick="steal()">Hello <script>alert(1)</script><img src="https://tracker.example/x.png"></p>',
      },
      source,
      originalAttachments: [],
      maxAttachmentBytes: 1024 * 1024,
    });
    expect(prepared.bodyHtml).toBeDefined();
    expect(prepared.bodyHtml).not.toMatch(/<script|onclick|<img|tracker\.example/i);
    expect(prepared.bodyHtml).toContain('<blockquote>');
    expect(prepared.bodyText).toContain('> ');
  });
});

describe('sanitizeHtml', () => {
  it('strips scripts, handlers, images, styles and dangerous URLs', () => {
    const clean = sanitizeHtml(
      '<div style="color:red" onmouseover="x()"><a href="javascript:alert(1)">click</a><a href="https://example.com">ok</a><iframe src="https://bad"></iframe><img src="cid:x"><p>text</p></div>',
    );
    expect(clean).not.toMatch(/onmouseover|javascript:|iframe|<img|style=/i);
    expect(clean).toContain('https://example.com');
    expect(clean).toContain('<p>text</p>');
  });
});
