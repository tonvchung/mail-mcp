import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers.js';
import { encodeId } from '../src/core/idCodec.js';
import { MailMcpError } from '../src/core/errors.js';
import type { ConfirmRequest } from '../src/core/service.js';

let env: TestEnv | null = null;

function setup(options: Parameters<typeof createTestEnv>[0] = {}): TestEnv {
  env = createTestEnv(options);
  return env;
}

afterEach(() => {
  env?.cleanup();
  env = null;
});

function baseSend(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'new' as const,
    to: ['alice@example.org'],
    subject: 'Hello',
    body_text: 'Body text',
    ...overrides,
  };
}

describe('send policy', () => {
  it('requires confirmation under confirm policy and never falls back when unsupported', async () => {
    const e = setup({ policy: 'confirm' });
    await expect(e.service.send(baseSend())).rejects.toMatchObject({ code: 'CONFIRMATION_UNSUPPORTED' });
    expect(e.adapter.sendCalls).toHaveLength(0);
    expect(e.adapter.drafts.size).toBe(0);

    const audit = e.store.listAudit().map((row) => ({ action: row.action, decision: row.decision, result: row.result }));
    expect(audit).toContainEqual({ action: 'mail_send', decision: 'confirm:unsupported', result: 'blocked' });
  });

  it('blocks sending on decline, cancel and timeout', async () => {
    const e = setup({ policy: 'confirm' });
    await expect(e.service.send(baseSend(), { confirm: async () => 'decline' })).rejects.toMatchObject({ code: 'SEND_DECLINED' });
    await expect(e.service.send(baseSend(), { confirm: async () => 'cancel' })).rejects.toMatchObject({ code: 'SEND_DECLINED' });
    await expect(e.service.send(baseSend(), { confirm: async () => 'timeout' })).rejects.toMatchObject({ code: 'CONFIRM_TIMEOUT' });
    await expect(
      e.service.send(baseSend(), {
        confirm: async () => {
          throw new MailMcpError('CONFIRM_TIMEOUT', 'server-side timeout');
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFIRM_TIMEOUT' });
    expect(e.adapter.sendCalls).toHaveLength(0);
    expect(e.adapter.drafts.size).toBe(0);
  });

  it('sends after accept and exposes the final payload to the confirmer', async () => {
    const e = setup({ policy: 'confirm' });
    const staged = await e.service.stageAttachment(writeTempFile(e, 'report.txt', 'numbers'));
    const requests: ConfirmRequest[] = [];
    const result = await e.service.send(baseSend({ attachment_ids: [staged.attachment_id], bcc: ['secret@example.org'] }), {
      confirm: async (request) => {
        requests.push(request);
        return 'accept';
      },
    });
    expect(result.status).toBe('sent');
    expect(result.deduplicated).toBe(false);
    expect(result.account_id).toBe(e.primary.id);
    expect(e.adapter.sendCalls).toHaveLength(1);
    expect(e.adapter.sendCalls[0]?.attachments).toBe(1);

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.action).toBe('send');
    expect(request.payload.from).toBe('"Me" <me@example.com>');
    expect(request.payload.to).toEqual(['alice@example.org']);
    expect(request.payload.bcc).toEqual(['secret@example.org']);
    expect(request.payload.subject).toBe('Hello');
    expect(request.payload.body_preview).toContain('Body text');
    expect(request.payload.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(request.payload.body_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(request.payload.attachments).toHaveLength(1);
    expect(request.payload.attachments[0]).toMatchObject({ filename: 'report.txt', content_type: 'text/plain', size: 7 });
    expect(request.payload.attachments[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sends under host policy without a confirmer and audits policy:host', async () => {
    const e = setup({ policy: 'host' });
    const result = await e.service.send(baseSend());
    expect(result.status).toBe('sent');
    expect(e.adapter.sendCalls).toHaveLength(1);
    const audit = e.store.listAudit().find((row) => row.action === 'mail_send' && row.result === 'proceeding');
    expect(audit?.decision).toBe('policy:host');
    expect(audit?.result).toBe('proceeding');
  });
});

describe('send idempotency and delivery tracking', () => {
  it('deduplicates retries with the same key and rejects a reused key with a different payload', async () => {
    const e = setup();
    const key = 'order-1234';
    const first = await e.service.send(baseSend({ idempotency_key: key }));
    expect(first.deduplicated).toBe(false);
    expect(first.idempotency_key).toBe(key);

    const second = await e.service.send(baseSend({ idempotency_key: key }));
    expect(second.deduplicated).toBe(true);
    expect(second.rfc_message_id).toBe(first.rfc_message_id);
    expect(second.outbox_id).toBe(first.outbox_id);
    expect(e.adapter.sendCalls).toHaveLength(1);

    await expect(e.service.send(baseSend({ idempotency_key: key, subject: 'Different' }))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(e.adapter.sendCalls).toHaveLength(1);

    await expect(e.service.send(baseSend({ idempotency_key: 'short' }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('marks ambiguous delivery as unknown and never retries it automatically', async () => {
    const e = setup();
    e.adapter.nextSendError = new MailMcpError('DELIVERY_UNKNOWN', 'connection reset after DATA');
    const key = 'unknown-1234';
    await expect(e.service.send(baseSend({ idempotency_key: key }))).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    expect(e.adapter.sendCalls).toHaveLength(0);

    const record = e.store.getOutboxByKey(key);
    expect(record?.status).toBe('unknown');

    e.adapter.nextSendError = null;
    await expect(e.service.send(baseSend({ idempotency_key: key }))).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    expect(e.adapter.sendCalls).toHaveLength(0);
  });

  it('allows an explicit retry after a definite failure', async () => {
    const e = setup();
    e.adapter.nextSendError = new MailMcpError('PROVIDER_UNAVAILABLE', '503 before accept');
    e.adapter.failSendErrorOnce = true;
    const key = 'definite-fail-1';
    await expect(e.service.send(baseSend({ idempotency_key: key }))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(e.store.getOutboxByKey(key)?.status).toBe('failed');

    const retried = await e.service.send(baseSend({ idempotency_key: key }));
    expect(retried.status).toBe('sent');
    expect(retried.deduplicated).toBe(false);
    expect(e.adapter.sendCalls).toHaveLength(1);
    expect(e.store.getOutboxByKey(key)?.status).toBe('submitted');
  });
});

describe('draft lifecycle', () => {
  it('saves a draft and sends only the exact revision', async () => {
    const e = setup({ policy: 'confirm' });
    const draft = await e.service.saveDraft({
      mode: 'new',
      to: ['alice@example.org'],
      bcc: ['hidden@example.org'],
      subject: 'Draft subject',
      body_text: 'Draft body',
    });
    expect(draft.status).toBe('draft_saved');
    expect(draft.draft_id).toMatch(/^drf_/);
    expect(draft.bcc).toEqual(['hidden@example.org']);
    expect(e.adapter.drafts.size).toBe(1);

    await expect(e.service.sendDraft({ draft_id: draft.draft_id, revision: 'wrong-rev' })).rejects.toMatchObject({
      code: 'DRAFT_CHANGED',
    });
    expect(e.adapter.sendDraftCalls).toBe(0);

    await expect(e.service.sendDraft({ draft_id: draft.draft_id, revision: draft.revision })).rejects.toMatchObject({
      code: 'CONFIRMATION_UNSUPPORTED',
    });
    expect(e.adapter.sendDraftCalls).toBe(0);

    await expect(
      e.service.sendDraft({ draft_id: draft.draft_id, revision: draft.revision }, { confirm: async () => 'decline' }),
    ).rejects.toMatchObject({ code: 'SEND_DECLINED' });
    expect(e.adapter.sendDraftCalls).toBe(0);
    expect(e.adapter.drafts.has('draft-1')).toBe(true);

    const requests: ConfirmRequest[] = [];
    const sent = await e.service.sendDraft(
      { draft_id: draft.draft_id, revision: draft.revision },
      {
        confirm: async (request) => {
          requests.push(request);
          return 'accept';
        },
      },
    );
    expect(sent.status).toBe('sent');
    expect(sent.draft_id).toBe(draft.draft_id);
    expect(sent.deduplicated).toBe(false);
    expect(e.adapter.sendDraftCalls).toBe(1);
    expect(requests[0]?.payload.draft_id).toBe(draft.draft_id);
    expect(requests[0]?.payload.draft_revision).toBe(draft.revision);

    // Simulate providers that remove the draft after sending: retrying the same
    // draft revision still returns the original receipt rather than NOT_FOUND.
    e.adapter.drafts.delete('draft-1');
    const duplicate = await e.service.sendDraft({ draft_id: draft.draft_id, revision: draft.revision });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.rfc_message_id).toBe(sent.rfc_message_id);
    expect(e.adapter.sendDraftCalls).toBe(1);
  });

  it('returns DELIVERY_UNKNOWN for a send draft attempt stuck in pending', async () => {
    const e = setup();
    const draft = await e.service.saveDraft({ mode: 'new', to: ['alice@example.org'], body_text: 'Body' });
    const rawRef = 'draft-1';
    e.store.beginOutbox({
      idempotencyKey: `draft:${draft.draft_id}:${draft.revision}`,
      accountId: e.primary.id,
      kind: 'send_draft',
      payloadHash: 'hash',
    });
    await expect(e.service.sendDraft({ draft_id: draft.draft_id, revision: draft.revision })).rejects.toMatchObject({
      code: 'DELIVERY_UNKNOWN',
    });
    expect(e.store.getOutboxByKey(`draft:${draft.draft_id}:${draft.revision}`)?.status).toBe('unknown');
    expect(e.adapter.sendDraftCalls).toBe(0);
    expect(e.adapter.drafts.has(rawRef)).toBe(true);
  });
});

describe('staged attachments', () => {
  it('stages files into the sandbox and attaches them to drafts', async () => {
    const e = setup();
    const staged = await e.service.stageAttachment(writeTempFile(e, 'notes.txt', 'hello'));
    expect(staged.filename).toBe('notes.txt');
    expect(staged.content_type).toBe('text/plain');
    expect(staged.size).toBe(5);
    expect(staged.attachment_id).toMatch(/^att_/);

    const draft = await e.service.saveDraft({
      mode: 'new',
      to: ['alice@example.org'],
      body_text: 'See attached',
      attachment_ids: [staged.attachment_id],
    });
    expect(draft.attachments).toEqual([{ filename: 'notes.txt', content_type: 'text/plain', size: 5 }]);
  });

  it('rejects source message attachments and malformed staged ids', async () => {
    const e = setup();
    const sourceAttachmentId = encodeId('att', e.primary.id, 'provider-att-1');
    await expect(
      e.service.saveDraft({ mode: 'new', to: ['alice@example.org'], body_text: 'x', attachment_ids: [sourceAttachmentId] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const traversal = encodeId('att', 'staged', JSON.stringify({ s: '../config.json', n: 'evil', t: 'text/plain', z: 1 }));
    await expect(
      e.service.saveDraft({ mode: 'new', to: ['alice@example.org'], body_text: 'x', attachment_ids: [traversal] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const notJson = encodeId('att', 'staged', 'not-json');
    await expect(
      e.service.saveDraft({ mode: 'new', to: ['alice@example.org'], body_text: 'x', attachment_ids: [notJson] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const missing = encodeId('att', 'staged', JSON.stringify({ s: 'missing-file.txt', n: 'gone.txt', t: 'text/plain', z: 1 }));
    await expect(
      e.service.saveDraft({ mode: 'new', to: ['alice@example.org'], body_text: 'x', attachment_ids: [missing] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(e.service.stageAttachment(path.join(e.dir, 'does-not-exist.txt'))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});

describe('account scoping and organize', () => {
  it('lists accounts without credentials and honours default account', async () => {
    const e = setup();
    const accounts = e.service.listAccounts();
    expect(accounts.default_account_id).toBe(e.primary.id);
    expect(accounts.accounts).toHaveLength(2);
    expect(accounts.accounts[0]).toMatchObject({ id: e.primary.id, email: 'me@example.com', is_default: true, send_policy: 'host' });
    expect(accounts.accounts[1]).toMatchObject({ id: e.secondary.id, is_default: false });
    expect(JSON.stringify(accounts)).not.toContain('credentialRef');
    expect(JSON.stringify(accounts)).not.toContain('account:acc_primary');
  });

  it('scopes search, read and organize ids to their account', async () => {
    const e = setup();
    e.adapter.searchResult = {
      messages: [
        {
          ref: 'm-1',
          threadRef: 't-1',
          folderRef: 'inbox',
          subject: 'Hi',
          from: [{ email: 'alice@example.org' }],
          to: [{ email: 'me@example.com' }],
          date: '2026-12-01T08:00:00.000Z',
          snippet: 'Hello',
          unread: true,
        },
      ],
      nextCursor: 'cursor-2',
    };
    const search = await e.service.search({ query: 'hello' });
    expect(search.account_id).toBe(e.primary.id);
    expect(search.next_cursor).toBe('cursor-2');
    expect(search.messages[0]?.id).toBe(encodeId('msg', e.primary.id, 'm-1'));
    expect(search.messages[0]?.folder_id).toBe(encodeId('fld', e.primary.id, 'inbox'));

    const foreignFolder = encodeId('fld', e.secondary.id, 'inbox');
    await expect(e.service.search({ folder_id: foreignFolder })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const primaryMessage = encodeId('msg', e.primary.id, 'm-1');
    const detail = await e.service.read({ message_id: primaryMessage });
    expect(detail.untrusted).toBe(true);
    expect(detail.body_text).toBe('Original body');
    await expect(e.service.read({ message_id: 'msg_broken' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      e.service.organize({ account_id: e.secondary.id, message_ids: [primaryMessage], action: 'mark_read' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const secondaryMessage = encodeId('msg', e.secondary.id, 'm-2');
    await expect(
      e.service.organize({ message_ids: [primaryMessage, secondaryMessage], action: 'mark_read' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(e.adapter.organizeCalls).toHaveLength(0);

    await expect(e.service.organize({ message_ids: [primaryMessage], action: 'move' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const target = encodeId('fld', e.primary.id, 'archive-ref');
    const moved = await e.service.organize({
      message_ids: [primaryMessage],
      action: 'move',
      target_folder_id: target,
    });
    expect(moved.succeeded).toEqual([primaryMessage]);
    expect(e.adapter.organizeCalls).toHaveLength(1);
    expect(e.adapter.organizeCalls[0]?.refs).toEqual(['m-1']);
    expect(e.adapter.organizeCalls[0]?.request).toEqual({ action: 'move', targetFolderRef: 'archive-ref' });
  });

  it('derives reply/forward recipients from the source message account', async () => {
    const e = setup({ policy: 'host' });
    const sourceId = encodeId('msg', e.secondary.id, 'source-1');
    const reply = await e.service.send({
      mode: 'reply',
      source_message_id: sourceId,
      body_text: 'Replying',
    });
    expect(reply.account_id).toBe(e.secondary.id);
    expect(e.adapter.sendCalls).toHaveLength(1);
    expect(e.adapter.sendCalls[0]).toMatchObject({
      kind: 'send',
      accountId: e.secondary.id,
      subject: 'Re: Original subject',
      to: ['alice@example.org'],
    });
    await expect(
      e.service.send({
        account_id: e.primary.id,
        mode: 'reply',
        source_message_id: sourceId,
        body_text: 'Mismatch',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

function writeTempFile(e: TestEnv, name: string, content: string): string {
  const filePath = path.join(e.dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}
