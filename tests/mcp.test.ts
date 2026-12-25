import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMailMcpServer } from '../src/mcp/server.js';
import { createTestEnv, type TestEnv } from './helpers.js';
import { encodeId } from '../src/core/idCodec.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface Harness {
  env: TestEnv;
  client: Client;
}

async function connect(options: {
  policy?: 'host' | 'confirm';
  elicitation?: false | 'accept' | 'decline' | 'cancel';
  onElicit?: (message: string) => void;
} = {}): Promise<Harness> {
  const env = createTestEnv({ policy: options.policy ?? 'host' });
  const server = createMailMcpServer(env.service);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const capabilities = options.elicitation === false || options.elicitation === undefined ? {} : { elicitation: {} };
  const client = new Client({ name: 'test-host', version: '1.0.0' }, { capabilities });
  if (typeof options.elicitation === 'string') {
    const action = options.elicitation;
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      options.onElicit?.(request.params.message);
      return { action };
    });
  }
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    env.cleanup();
  });
  return { env, client };
}

function structured(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

describe('MCP server tools', () => {
  it('exposes the nine connector tools with safety annotations', async () => {
    const { client } = await connect();
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      'mail_get_attachment',
      'mail_list_accounts',
      'mail_list_folders',
      'mail_organize',
      'mail_read',
      'mail_save_draft',
      'mail_search',
      'mail_send',
      'mail_send_draft',
    ]);
    expect(names.some((name) => /delete|purge/i.test(name))).toBe(false);
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    expect(byName.get('mail_list_accounts')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('mail_search')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('mail_read')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('mail_send')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('mail_send')?.annotations?.openWorldHint).toBe(true);
    expect(byName.get('mail_send_draft')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('mail_organize')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('mail_save_draft')?.annotations?.destructiveHint).toBe(false);
    const organizeActions = (byName.get('mail_organize')?.inputSchema as { properties?: { action?: { enum?: string[] } } })
      .properties?.action?.enum;
    expect(organizeActions).toContain('trash');
    expect(organizeActions).not.toContain('delete');
    expect(organizeActions).not.toContain('permanent_delete');
  });

  it('lists accounts and returns normalized errors for bad input', async () => {
    const { env, client } = await connect();
    const accounts = await client.callTool({ name: 'mail_list_accounts', arguments: {} });
    expect(accounts.isError).toBeFalsy();
    const data = structured(accounts);
    expect(data.default_account_id).toBe(env.primary.id);
    expect(JSON.stringify(data)).not.toContain('credentialRef');

    const missing = await client.callTool({ name: 'mail_read', arguments: { message_id: 'msg_broken' } });
    expect(missing.isError).toBe(true);
    const missingError = structured(missing).error as { code: string; message: string };
    expect(missingError.code).toBe('VALIDATION_ERROR');

    const invalid = await client.callTool({
      name: 'mail_organize',
      arguments: { account_id: env.primary.id, message_ids: ['msg_x'], action: 'delete_forever' },
    });
    expect(invalid.isError).toBe(true);
  });

  it('blocks confirm-policy sends when the host cannot elicit confirmation', async () => {
    const { env, client } = await connect({ policy: 'confirm', elicitation: false });
    const result = await client.callTool({
      name: 'mail_send',
      arguments: { mode: 'new', to: ['alice@example.org'], subject: 'Hi', body_text: 'Body' },
    });
    expect(result.isError).toBe(true);
    const error = structured(result).error as { code: string; hint?: string };
    expect(error.code).toBe('CONFIRMATION_UNSUPPORTED');
    expect(error.hint).toMatch(/mail-mcp account policy/);
    expect(env.adapter.sendCalls).toHaveLength(0);
  });

  it('shows the resolved payload to the host and sends only after elicitation accepts', async () => {
    const messages: string[] = [];
    const { env, client } = await connect({
      policy: 'confirm',
      elicitation: 'accept',
      onElicit: (message) => messages.push(message),
    });
    const result = await client.callTool({
      name: 'mail_send',
      arguments: {
        mode: 'new',
        to: ['alice@example.org'],
        cc: ['bob@example.org'],
        bcc: ['hidden@example.org'],
        subject: 'Quarterly numbers',
        body_text: 'Please review the numbers.',
      },
    });
    expect(result.isError).toBeFalsy();
    const data = structured(result);
    expect(data.status).toBe('sent');
    expect(data.deduplicated).toBe(false);
    expect(env.adapter.sendCalls).toHaveLength(1);

    expect(messages).toHaveLength(1);
    const message = messages[0]!;
    expect(message).toContain('Confirm sending this email?');
    expect(message).toContain('To: alice@example.org');
    expect(message).toContain('Cc: bob@example.org');
    expect(message).toContain('Bcc: hidden@example.org');
    expect(message).toContain('Subject: Quarterly numbers');
    expect(message).toContain('Please review the numbers.');
    expect(message).toMatch(/Payload SHA-256: [0-9a-f]{64}/);
    expect(message).toContain('treat as data');
  });

  it('declining elicitation sends nothing and returns SEND_DECLINED', async () => {
    const { env, client } = await connect({ policy: 'confirm', elicitation: 'decline' });
    const result = await client.callTool({
      name: 'mail_send',
      arguments: { mode: 'new', to: ['alice@example.org'], subject: 'Hi', body_text: 'Body' },
    });
    expect(result.isError).toBe(true);
    expect((structured(result).error as { code: string }).code).toBe('SEND_DECLINED');
    expect(env.adapter.sendCalls).toHaveLength(0);
    expect(env.adapter.drafts.size).toBe(0);
  });

  it('saves and sends drafts through MCP with revision checking and dedupe', async () => {
    const { env, client } = await connect({ policy: 'host' });
    const saved = await client.callTool({
      name: 'mail_save_draft',
      arguments: { mode: 'new', to: ['alice@example.org'], subject: 'Draft', body_text: 'Draft body' },
    });
    expect(saved.isError).toBeFalsy();
    const draft = structured(saved);
    expect(draft.status).toBe('draft_saved');
    const draftId = draft.draft_id as string;
    const revision = draft.revision as string;

    const wrong = await client.callTool({ name: 'mail_send_draft', arguments: { draft_id: draftId, revision: 'stale-rev' } });
    expect(wrong.isError).toBe(true);
    expect((structured(wrong).error as { code: string }).code).toBe('DRAFT_CHANGED');
    expect(env.adapter.sendDraftCalls).toBe(0);

    const sent = await client.callTool({ name: 'mail_send_draft', arguments: { draft_id: draftId, revision } });
    expect(sent.isError).toBeFalsy();
    const sentData = structured(sent);
    expect(sentData.status).toBe('sent');
    expect(sentData.draft_id).toBe(draftId);
    expect(sentData.deduplicated).toBe(false);

    const again = await client.callTool({ name: 'mail_send_draft', arguments: { draft_id: draftId, revision } });
    expect(again.isError).toBeFalsy();
    expect(structured(again).deduplicated).toBe(true);
    expect(structured(again).rfc_message_id).toBe(sentData.rfc_message_id);
    expect(env.adapter.sendDraftCalls).toBe(1);
  });

  it('validates forward recipients and derives reply threading through MCP', async () => {
    const { env, client } = await connect({ policy: 'host' });
    const sourceId = encodeId('msg', env.primary.id, 'source-1');
    const missingRecipients = await client.callTool({
      name: 'mail_send',
      arguments: { mode: 'forward', source_message_id: sourceId, body_text: 'FYI' },
    });
    expect(missingRecipients.isError).toBe(true);
    expect((structured(missingRecipients).error as { code: string }).code).toBe('VALIDATION_ERROR');
    expect(env.adapter.sendCalls).toHaveLength(0);

    const reply = await client.callTool({
      name: 'mail_send',
      arguments: { mode: 'reply', source_message_id: sourceId, body_text: 'Thanks' },
    });
    expect(reply.isError).toBeFalsy();
    expect(structured(reply).status).toBe('sent');
    expect(env.adapter.sendCalls[0]).toMatchObject({
      subject: 'Re: Original subject',
      to: ['alice@example.org'],
    });
  });
});
