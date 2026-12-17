/**
 * Bedrock provider: AWS Signature V4 known-answer tests.
 *
 * The other Bedrock tests mock fetch and never look at the signature, so a
 * signer that disagrees with AWS still passes them. These tests pin the exact
 * request URL and Authorization header the provider produces against values
 * computed offline by two official AWS signers, with frozen time and the dummy
 * credentials from AWS's own documentation examples:
 *
 *   - botocore 1.40.41 (SigV4Auth; wire path taken from a real
 *     bedrock-runtime InvokeModel request built by the botocore client)
 *   - @smithy/signature-v4 5.7.6 (applyChecksum: false)
 *
 * Both produced identical signatures for every case below. No call to AWS is
 * made: fetch is replaced and only its arguments are inspected.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BedrockProvider } from '../../../../../src/shared/llm/providers/bedrock';

vi.mock('../../../../../src/learning/token-tracker.js', () => ({
  TokenMetricsCollector: { recordTokenUsage: vi.fn() },
}));

const ACCESS_KEY_ID = 'AKIDEXAMPLE';
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const FROZEN_TIME = new Date('2026-01-01T00:00:00Z');
const HOST = 'bedrock-runtime.us-east-1.amazonaws.com';
const CREDENTIAL = `Credential=${ACCESS_KEY_ID}/20260101/us-east-1/bedrock/aws4_request`;

// Serialises to exactly the body the golden signatures were computed over.
const BODY = {
  anthropic_version: 'bedrock-2023-05-31',
  max_tokens: 1,
  messages: [{ role: 'user', content: 'Hi' }],
};

interface SigV4Case {
  name: string;
  modelId: string;
  wirePath: string;
  signature: string;
}

const CASES: SigV4Case[] = [
  {
    name: 'model ID without a colon (control)',
    modelId: 'anthropic.claude-no-colon-control',
    wirePath: '/model/anthropic.claude-no-colon-control/invoke',
    signature: 'fba39de7b291c84f11cf89a67ee01709efb95821a3628e2571c5d696a24b3db2',
  },
  {
    name: 'model ID with a version colon',
    modelId: 'anthropic.claude-sonnet-4-5-v2:0',
    wirePath: '/model/anthropic.claude-sonnet-4-5-v2%3A0/invoke',
    signature: '1fc33f7bd488168b808385d0c3b49fc09184ee08e01419c53c6c8848d229b339',
  },
  {
    name: 'inference-profile ARN (colons and a slash)',
    modelId:
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-v2:0',
    wirePath:
      '/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ainference-profile%2Fus.anthropic.claude-sonnet-4-5-v2%3A0/invoke',
    signature: '979be10c6927e2a75e2aa221a9fb638afc355d342e8f49dcc49aa634057dbc65',
  },
];

describe('BedrockProvider SigV4 signing (known-answer)', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;
  const mockFetch = vi.fn();

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    global.fetch = mockFetch;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FROZEN_TIME);
  });

  afterEach(() => {
    vi.useRealTimers();
    global.fetch = originalFetch;
    process.env = originalEnv;
  });

  async function invoke(modelId: string, sessionToken?: string) {
    const provider = new BedrockProvider({
      region: 'us-east-1',
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      sessionToken,
    });
    // invokeModel is the single place that builds the URL and signs it.
    await (provider as unknown as {
      invokeModel(id: string, body: Record<string, unknown>, timeoutMs: number): Promise<Response>;
    }).invokeModel(modelId, BODY, 5000);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    return { url, headers: init.headers as Record<string, string>, body: init.body };
  }

  it.each(CASES)('$name: sends the SDK wire path and the official signature', async (c) => {
    const { url, headers, body } = await invoke(c.modelId);

    expect(body).toBe(JSON.stringify(BODY));
    expect(headers['X-Amz-Date']).toBe('20260101T000000Z');
    expect(headers['Authorization']).toBe(
      `AWS4-HMAC-SHA256 ${CREDENTIAL}, SignedHeaders=content-type;host;x-amz-date, Signature=${c.signature}`
    );
    expect(url).toBe(`https://${HOST}${c.wirePath}`);
  });

  it('signs the session token header with temporary credentials', async () => {
    const { headers } = await invoke('anthropic.claude-sonnet-4-5-v2:0', 'FQoGZXIvYXdzEXAMPLETOKEN');

    expect(headers['X-Amz-Security-Token']).toBe('FQoGZXIvYXdzEXAMPLETOKEN');
    expect(headers['Authorization']).toBe(
      `AWS4-HMAC-SHA256 ${CREDENTIAL}, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, ` +
        'Signature=f306cfaac325d30cb0e95e97a27abaa93d1e40d4452a2009075ff6791a58e04b'
    );
  });

  it('generate() sends a mapped canonical model name to the encoded Bedrock ID', async () => {
    mockFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          model: 'anthropic.claude-sonnet-4-5-v2:0',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200 }
      )
    );
    const provider = new BedrockProvider({
      region: 'us-east-1',
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
    });

    await provider.generate('Hi', { model: 'claude-sonnet-4-5' });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://${HOST}/model/anthropic.claude-sonnet-4-5-v2%3A0/invoke`);
  });
});
