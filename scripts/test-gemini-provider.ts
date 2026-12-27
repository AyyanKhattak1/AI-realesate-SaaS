import assert from 'node:assert/strict';
import { GeminiProvider, GeminiProviderError } from '../src/providers/ai/gemini-provider.ts';
import { ToolRegistry, TOOL_NAMES } from '../src/modules/chat/tool-registry.ts';
import { resetEnvCacheForTesting } from '../src/lib/env.ts';
import type { AIMessage } from '../src/types/providers.ts';

let passed = 0;
const failures: string[] = [];

async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : 'unknown failure'}`);
  }
}

function mockFetchResponse(body: Record<string, unknown>, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

function mockGeminiCompletion(text?: string, functionCalls?: Array<{ name: string; args?: Record<string, unknown> }>, finishReason = 'STOP') {
  const parts: Array<Record<string, unknown>> = [];
  if (text !== undefined) {
    parts.push({ text });
  }
  if (functionCalls && functionCalls.length > 0) {
    for (const fc of functionCalls) {
      parts.push({
        functionCall: {
          name: fc.name,
          args: fc.args ?? {},
        },
      });
    }
  }

  return mockFetchResponse({
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason,
      },
    ],
    usageMetadata: {
      promptTokenCount: 12,
      candidatesTokenCount: 6,
      totalTokenCount: 18,
    },
  });
}

function providerFor(
  responses: Response[],
  capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = []
): GeminiProvider {
  return new GeminiProvider({
    apiKey: 'test-gemini-api-key-never-log',
    model: 'gemini-2.5-flash',
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      let body: Record<string, unknown> = {};
      try {
        if (init?.body) {
          body = JSON.parse(String(init.body)) as Record<string, unknown>;
        }
      } catch {
        // Ignored
      }
      capturedRequests.push({ url, body });
      const nextResponse = responses.shift();
      if (!nextResponse) {
        throw new Error('No controlled mock response remaining.');
      }
      return nextResponse;
    },
  });
}

async function expectGeminiError(run: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(
    run,
    (error: unknown) => error instanceof GeminiProviderError && error.code === code
  );
}

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------

await test('Gemini SDK requests use the explicitly configured v1beta API version', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = providerFor([mockGeminiCompletion('Version probe complete.')], capturedRequests);

  await provider.generateCompletion([{ role: 'user', content: 'Synthetic API version probe.' }]);

  const requestUrl = new URL(capturedRequests[0]?.url ?? '');
  assert.equal(requestUrl.pathname, '/v1beta/models/gemini-2.5-flash:generateContent');
});

await test('normal text completion and usage mapping', async () => {
  const provider = providerFor([mockGeminiCompletion('Hello from Gemini!')]);
  const result = await provider.generateCompletion(
    [{ role: 'user', content: 'Hello' }],
    { systemPrompt: 'Be a real estate assistant.' }
  );

  assert.equal(result.message.content, 'Hello from Gemini!');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, {
    promptTokens: 12,
    completionTokens: 6,
    totalTokens: 18,
  });
});

await test('single tool call parses functionCall into AIToolCall contract', async () => {
  const provider = providerFor([
    mockGeminiCompletion(undefined, [{ name: 'search_properties', args: { city: 'Dubai' } }]),
  ]);

  const result = await provider.generateCompletion(
    [{ role: 'user', content: 'Find villas in Dubai' }],
    {
      tools: [
        {
          name: 'search_properties',
          description: 'Search catalog',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
    }
  );

  assert.equal(result.finishReason, 'tool_calls');
  assert.equal(result.message.toolCalls?.length, 1);
  assert.equal(result.message.toolCalls[0]?.name, 'search_properties');
  assert.deepEqual(result.message.toolCalls[0]?.arguments, { city: 'Dubai' });
  assert.ok(result.message.toolCalls[0]?.id.startsWith('call_search_properties'));
});

await test('multiple tool calls are preserved in order', async () => {
  const provider = providerFor([
    mockGeminiCompletion(undefined, [
      { name: 'search_properties', args: { city: 'Dubai' } },
      { name: 'get_property_details', args: { propertyId: 'p-100' } },
    ]),
  ]);

  const result = await provider.generateCompletion([{ role: 'user', content: 'Search and inspect' }]);

  assert.equal(result.finishReason, 'tool_calls');
  assert.equal(result.message.toolCalls?.length, 2);
  assert.equal(result.message.toolCalls[0]?.name, 'search_properties');
  assert.equal(result.message.toolCalls[1]?.name, 'get_property_details');
  assert.deepEqual(result.message.toolCalls[1]?.arguments, { propertyId: 'p-100' });
});

await test('tool responses and assistant tool calls serialize correctly for multi-turn continuation', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = providerFor(
    [
      mockGeminiCompletion(undefined, [{ name: 'search_properties', args: { city: 'Dubai' } }]),
      mockGeminiCompletion('I found 3 listings in Dubai.'),
    ],
    capturedRequests
  );

  const first = await provider.generateCompletion([{ role: 'user', content: 'Show villas' }]);
  assert.equal(first.finishReason, 'tool_calls');

  const history: AIMessage[] = [
    { role: 'user', content: 'Show villas' },
    { role: 'assistant', content: first.message.content, toolCalls: first.message.toolCalls },
    {
      role: 'tool',
      toolCallId: first.message.toolCalls![0].id,
      name: 'search_properties',
      content: JSON.stringify({ success: true, count: 3 }),
    },
  ];

  const second = await provider.generateCompletion(history);
  assert.equal(second.message.content, 'I found 3 listings in Dubai.');

  // Verify request serialization of second turn
  const secondRequestBody = capturedRequests[1]?.body;
  assert.ok(secondRequestBody, 'Second request body was captured');
  type FRPart = { role: string; parts: Array<Record<string, Record<string, unknown>>> };
  const contents = secondRequestBody.contents as FRPart[];
  assert.ok(Array.isArray(contents), 'contents is an array');
  assert.equal(contents.length, 3);
  assert.equal(contents[0]?.role, 'user');
  assert.equal(contents[1]?.role, 'model');
  assert.ok(contents[1]?.parts?.[0]?.functionCall);
  assert.equal(contents[2]?.role, 'user');
  assert.ok(contents[2]?.parts?.[0]?.functionResponse);
  assert.equal(contents[2]?.parts?.[0]?.functionResponse?.name, 'search_properties');
  assert.deepEqual(contents[2]?.parts?.[0]?.functionResponse?.response, { success: true, count: 3 });
});

await test('consecutive tool messages merge into single user turn with multiple functionResponse parts', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = providerFor([mockGeminiCompletion('Both executed.')], capturedRequests);

  const history: AIMessage[] = [
    { role: 'user', content: 'Compare two properties' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'call_1', name: 'tool_a', arguments: { id: '1' } },
        { id: 'call_2', name: 'tool_b', arguments: { id: '2' } },
      ],
    },
    { role: 'tool', toolCallId: 'call_1', name: 'tool_a', content: '{"a":1}' },
    { role: 'tool', toolCallId: 'call_2', name: 'tool_b', content: '{"b":2}' },
  ];

  await provider.generateCompletion(history);

  const body = capturedRequests[0]?.body;
  const contents = body?.contents as Array<{ role: string; parts: Array<Record<string, Record<string, unknown>>> }>;
  assert.equal(contents.length, 3);
  assert.equal(contents[2]?.role, 'user');
  assert.equal(contents[2]?.parts?.length, 2, 'Consecutive tool parts merged into single user turn');
  assert.equal(contents[2]?.parts[0]?.functionResponse?.name, 'tool_a');
  assert.equal(contents[2]?.parts[1]?.functionResponse?.name, 'tool_b');
});

await test('Gemini thought signature survives tool-call extraction and follow-up serialization', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const signature = 'synthetic-thought-signature-opaque';
  const signedResponse = mockFetchResponse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'signed-call', name: 'tool_a', args: { query: 'safe' } }, thoughtSignature: signature }] }, finishReason: 'STOP' }] });
  const provider = providerFor([signedResponse, mockGeminiCompletion('done')], capturedRequests);
  const first = await provider.generateCompletion([{ role: 'user', content: 'search' }]);
  assert.equal(first.message.toolCalls?.[0]?.providerMetadata?.geminiThoughtSignature, signature);
  const followup = [
    { role: 'user' as const, content: 'search' },
    { role: 'assistant' as const, content: '', toolCalls: first.message.toolCalls },
    { role: 'tool' as const, name: 'tool_a', toolCallId: 'signed-call', content: '{"success":true}' },
  ];
  await provider.generateCompletion(followup);
  const body = capturedRequests[1]?.body;
  const contents = body?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.equal(contents[1]?.parts[0]?.thoughtSignature, signature);
  assert.deepEqual(contents[1]?.parts[0]?.functionCall, { name: 'tool_a', args: { query: 'safe' }, id: 'signed-call' });
});

await test('multiple Gemini thought signatures remain attached to their original calls', async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const signatureA = 'opaque-signature-alpha';
  const signatureB = 'opaque-signature-beta';
  const response = mockFetchResponse({ candidates: [{ content: { role: 'model', parts: [
    { functionCall: { id: 'call-a', name: 'tool_a', args: { key: 'a' } }, thoughtSignature: signatureA },
    { functionCall: { id: 'call-b', name: 'tool_b', args: { key: 'b' } }, thoughtSignature: signatureB },
  ] }, finishReason: 'STOP' }] });
  const provider = providerFor([response, mockGeminiCompletion('done')], captured);
  const completion = await provider.generateCompletion([{ role: 'user', content: 'do both' }]);
  assert.deepEqual(completion.message.toolCalls?.map((call) => [call.name, call.providerMetadata?.geminiThoughtSignature]), [
    ['tool_a', signatureA], ['tool_b', signatureB],
  ]);
  await provider.generateCompletion([
    { role: 'user', content: 'do both' },
    { role: 'assistant', content: '', toolCalls: completion.message.toolCalls },
    { role: 'tool', name: 'tool_a', toolCallId: 'call-a', content: '{"ok":true}' },
    { role: 'tool', name: 'tool_b', toolCallId: 'call-b', content: '{"ok":true}' },
  ]);
  const contents = captured[1]?.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(contents[1]?.parts.map((part) => part.thoughtSignature), [signatureA, signatureB]);
  assert.deepEqual(contents[1]?.parts.map((part) => (part.functionCall as { id: string }).id), ['call-a', 'call-b']);
});

await test('signatures survive sequential Gemini tool rounds and preserve response pairing', async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const signatureA = 'opaque-round-one-signature';
  const signatureB = 'opaque-round-two-signature';
  const provider = providerFor([
    mockFetchResponse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'round-one', name: 'tool_a', args: { step: 1 } }, thoughtSignature: signatureA }] }, finishReason: 'STOP' }] }),
    mockFetchResponse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'round-two', name: 'tool_b', args: { step: 2 } }, thoughtSignature: signatureB }] }, finishReason: 'STOP' }] }),
    mockGeminiCompletion('complete'),
  ], captured);
  const first = await provider.generateCompletion([{ role: 'user', content: 'two steps' }]);
  const history = [
    { role: 'user' as const, content: 'two steps' },
    { role: 'assistant' as const, content: '', toolCalls: first.message.toolCalls },
    { role: 'tool' as const, name: 'tool_a', toolCallId: 'round-one', content: '{"step":1}' },
  ];
  const second = await provider.generateCompletion(history);
  history.push(
    { role: 'assistant', content: '', toolCalls: second.message.toolCalls },
    { role: 'tool', name: 'tool_b', toolCallId: 'round-two', content: '{"step":2}' },
  );
  await provider.generateCompletion(history);
  const thirdContents = captured[2]?.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  const modelCalls = thirdContents.filter((entry) => entry.role === 'model').flatMap((entry) => entry.parts);
  assert.deepEqual(modelCalls.map((part) => part.thoughtSignature), [signatureA, signatureB]);
  const responses = thirdContents.filter((entry) => entry.role === 'user').flatMap((entry) => entry.parts).filter((part) => part.functionResponse);
  assert.deepEqual(responses.map((part) => (part.functionResponse as { id: string }).id), ['round-one', 'round-two']);
});

await test('registered tool schemas serialize with Gemini-compatible keywords and union behavior', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const registry = new ToolRegistry();
  const provider = providerFor([mockGeminiCompletion('Schema probe complete.')], capturedRequests);
  await provider.generateCompletion([{ role: 'user', content: 'Synthetic schema compatibility probe.' }], {
    tools: registry.getToolDefinitions(),
  });

  const body = capturedRequests[0]?.body;
  assert.ok(body, 'Serialized request body was captured by the mock fetch');
  const declarations = (body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]?.functionDeclarations;
  assert.ok(declarations && declarations.length === registry.getToolDefinitions().length, 'All registered tools are serialized');
  assert.equal(declarations?.length, 11);
  assert.deepEqual(
    declarations?.map((declaration) => declaration.name).sort(),
    Object.values(TOOL_NAMES).sort(),
    'Provider declarations contain the actual registered tool set',
  );

  const hasKeyword = (value: unknown, keyword: string): boolean => {
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, nested]) => key === keyword || hasKeyword(nested, keyword));
  };
  assert.equal(hasKeyword(declarations, 'oneOf'), false);
  assert.equal(hasKeyword(declarations, 'uniqueItems'), false);
  assert.equal(hasKeyword(declarations, 'additionalProperties'), false);

  const searchDeclaration = declarations.find((declaration) => declaration.name === TOOL_NAMES.SEARCH_PROPERTIES);
  const searchParameters = searchDeclaration?.parameters as { properties?: Record<string, unknown> } | undefined;
  const propertyType = searchParameters?.properties?.propertyType as { anyOf?: Array<{ type?: string }> } | undefined;
  assert.deepEqual(propertyType?.anyOf?.map((schema) => schema.type), ['STRING', 'ARRAY']);

  const compareDeclaration = declarations.find((declaration) => declaration.name === TOOL_NAMES.COMPARE_PROPERTIES);
  const compareParameters = compareDeclaration?.parameters as { properties?: Record<string, unknown> } | undefined;
  const propertyIds = compareParameters?.properties?.propertyIds as Record<string, unknown> | undefined;
  assert.equal(propertyIds?.minItems, '2');
  assert.equal(propertyIds?.maxItems, '4');

  const finalizeDeclaration = declarations.find((declaration) => declaration.name === TOOL_NAMES.FINALIZE_RESPONSE);
  const finalizeParameters = finalizeDeclaration?.parameters as { properties?: Record<string, { enum?: string[] }>; required?: string[]; anyOf?: Array<{ properties?: Record<string, { enum?: string[] }>; required?: string[] }> } | undefined;
  assert.deepEqual(finalizeParameters?.properties?.version?.enum, ['response_plan@1']);
  assert.deepEqual(finalizeParameters?.properties?.speechAct?.enum, ['greet', 'acknowledge', 'clarify', 'explain_unverified', 'offer_next_step', 'present_results']);
  assert.deepEqual(finalizeParameters?.required, ['version', 'speechAct']);
  const finalizeProperties = finalizeParameters?.properties as Record<string, { description?: string }> | undefined;
  assert.match(finalizeProperties?.acknowledgement?.description ?? '', /only for acknowledge/);
  assert.match(finalizeProperties?.clarification?.description ?? '', /only for clarify/);
  assert.match(finalizeProperties?.nextStep?.description ?? '', /only for offer_next_step/);
  assert.match(finalizeProperties?.propertyIds?.description ?? '', /exactly one property ID/);
});

await test('Gemini function-call arguments for finalize_response serialize and parse without loss', async () => {
  const args = { version: 'response_plan@1', speechAct: 'acknowledge', acknowledgement: 'request' };
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = providerFor([mockGeminiCompletion(undefined, [{ name: 'finalize_response', args }])], capturedRequests);
  const result = await provider.generateCompletion([{ role: 'user', content: 'Arrange a viewing.' }], { tools: new ToolRegistry().getToolDefinitions() });
  assert.deepEqual(result.message.toolCalls?.[0]?.arguments, args);
  assert.equal(result.message.toolCalls?.[0]?.name, 'finalize_response');
});

await test('systemPrompt and message.role === "system" are combined into systemInstruction', async () => {
  const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const provider = providerFor([mockGeminiCompletion('Understood.')], capturedRequests);

  await provider.generateCompletion(
    [
      { role: 'system', content: 'Internal agency rule: verify price.' },
      { role: 'user', content: 'Hello' },
    ],
    { systemPrompt: 'You are a helpful assistant.' }
  );

  const body = capturedRequests[0]?.body;
  const systemInstruction = body?.systemInstruction as { parts: Array<{ text: string }> };
  assert.ok(systemInstruction?.parts?.[0]?.text.includes('You are a helpful assistant.'));
  assert.ok(systemInstruction?.parts?.[0]?.text.includes('Internal agency rule: verify price.'));
});

await test('missing API key throws MISSING_API_KEY when no custom client provided', async () => {
  resetEnvCacheForTesting();
  const savedKey = process.env['GEMINI_API_KEY'];
  delete process.env['GEMINI_API_KEY'];
  try {
    const provider = new GeminiProvider({ apiKey: '' });
    await expectGeminiError(
      () => provider.generateCompletion([{ role: 'user', content: 'test' }]),
      'MISSING_API_KEY'
    );
  } finally {
    if (savedKey) process.env['GEMINI_API_KEY'] = savedKey;
    resetEnvCacheForTesting();
  }
});

await test('abort signal aborts request with ABORTED error', async () => {
  const provider = providerFor([mockGeminiCompletion('test')]);
  const controller = new AbortController();
  controller.abort();

  await expectGeminiError(
    () => provider.generateCompletion([{ role: 'user', content: 'test' }], { signal: controller.signal }),
    'ABORTED'
  );
});

await test('timeout aborts request with TIMEOUT error', async () => {
  const hangingProvider = new GeminiProvider({
    apiKey: 'test-key',
    timeoutMs: 10,
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }),
  });

  await expectGeminiError(
    () => hangingProvider.generateCompletion([{ role: 'user', content: 'test' }]),
    'TIMEOUT'
  );
});

await test('HTTP 401 and 403 map to AUTHENTICATION error without leaking secrets', async () => {
  const provider401 = providerFor([
    mockFetchResponse({ error: { code: 401, message: 'API_KEY_INVALID: super-secret-key-12345' } }, 401),
  ]);

  try {
    await provider401.generateCompletion([{ role: 'user', content: 'test' }]);
    assert.fail('Expected error to be thrown');
  } catch (err) {
    assert(err instanceof GeminiProviderError);
    assert.equal(err.code, 'AUTHENTICATION');
    assert(!err.message.includes('super-secret-key-12345'), 'Secret must not be exposed in error message');
    assert.equal(err.status, 401);
  }
});

await test('HTTP 400 retains sanitized unsupported-schema diagnostics', async () => {
  const provider = providerFor([
    mockFetchResponse({ error: { code: 400, message: `Invalid JSON payload: unknown name "oneOf" at tools[0].parameters. ${'x'.repeat(300)}` } }, 400),
  ]);
  try {
    await provider.generateCompletion([{ role: 'user', content: 'Please inspect PRIVATE_PROPERTY_REFERENCE' }]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    assert.equal(error.code, 'REQUEST_FAILED');
    assert.equal(error.status, 400);
    assert.equal(error.model, 'gemini-2.5-flash');
    assert.equal(error.diagnostics?.googleCode, 400);
    assert.equal(error.diagnostics?.googleStatus, 'UNKNOWN');
    assert.equal(error.diagnostics?.errorCategory, 'serialization');
    assert.match(error.diagnostics?.validationMessage ?? '', /oneOf/);
    assert.equal((error.diagnostics?.validationMessage?.length ?? 0) <= 240, true);
    assert.equal(error.message, 'Google Gemini could not process the request.');
  }
});

await test('HTTP 400 retains generic validation diagnostics', async () => {
  const provider = providerFor([
    mockFetchResponse({ error: { code: 400, message: 'Invalid argument: generationConfig.temperature must be between 0 and 2.' } }, 400),
  ]);
  try {
    await provider.generateCompletion([{ role: 'user', content: 'What homes are available?' }]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    assert.deepEqual(error.diagnostics, {
      conversationMessageCount: 1,
      functionCallCount: 0,
      functionResultCount: 0,
      googleCode: 400,
      googleStatus: 'UNKNOWN',
      errorCategory: 'invalid_argument',
      validationMessage: 'Invalid argument: generationConfig.temperature must be between 0 and 2.',
    });
  }
});

await test('HTTP 400 exposes allowlisted structured status, category, and exact input counts', async () => {
  const sentinel = 'PRIVATE_FUNCTION_ARGUMENT_SENTINEL';
  const provider = providerFor([
    mockFetchResponse({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `Invalid argument in function response ${sentinel}` } }, 400),
  ]);
  try {
    await provider.generateCompletion([
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'search_properties', arguments: { query: sentinel } }] },
      { role: 'tool', content: JSON.stringify({ privateResult: sentinel }), name: 'search_properties', toolCallId: 'call-1' },
      { role: 'user', content: 'Find a home.' },
    ]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    assert.equal(error.diagnostics?.googleCode, 400);
    assert.equal(error.diagnostics?.googleStatus, 'INVALID_ARGUMENT');
    assert.equal(error.diagnostics?.errorCategory, 'serialization');
    assert.equal(error.diagnostics?.conversationMessageCount, 3);
    assert.equal(error.diagnostics?.functionCallCount, 1);
    assert.equal(error.diagnostics?.functionResultCount, 1);
    assert.equal(JSON.stringify(error.diagnostics).includes(sentinel), false);
  }
});

await test('HTTP 400 unrecognized structured error message maps to unknown category', async () => {
  const provider = providerFor([mockFetchResponse({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'zorbax-flinder-unknown' } }, 400)]);
  try {
    await provider.generateCompletion([{ role: 'user', content: 'private visitor sentinel' }]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    assert.equal(error.diagnostics?.errorCategory, 'unknown');
    assert.equal(JSON.stringify(error.diagnostics).includes('private visitor sentinel'), false);
  }
});

await test('HTTP 400 diagnostics redact visitor content, credentials, email, and authorization values', async () => {
  const visitorMessage = 'PRIVATE_VISITOR_LOOKUP_9482';
  const apiKey = `AIza${'A'.repeat(35)}`;
  const bearer = 'Bearer private-auth-value-123';
  const email = 'visitor.private@example.test';
  const provider = providerFor([
    mockFetchResponse({
      error: {
        code: 400,
        message: `Invalid value ${visitorMessage}; echoed ${visitorMessage.slice(0, 15)}; api_key=${apiKey}; Authorization: ${bearer}; contact ${email}`,
      },
    }, 400),
  ]);
  try {
    await provider.generateCompletion([{ role: 'user', content: visitorMessage }]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    const diagnostic = error.diagnostics?.validationMessage ?? '';
    for (const secret of [visitorMessage, 'PRIVATE_VISITOR', apiKey, bearer, 'private-auth-value-123', email]) {
      assert.equal(diagnostic.includes(secret), false, `Diagnostic leaked ${secret}`);
    }
    assert.equal(diagnostic.length <= 240, true);
    assert.equal(error.message, 'Google Gemini could not process the request.');
  }
});

await test('sanitizer does not rewrite its visitor marker while redacting later source tokens', async () => {
  const source = 'Invalid JSON payload received. visitor content redacted.';
  const provider = providerFor([
    mockFetchResponse({ error: { code: 400, message: source } }, 400),
  ]);
  try {
    await provider.generateCompletion([{ role: 'user', content: source }]);
    assert.fail('Expected error to be thrown');
  } catch (error) {
    assert(error instanceof GeminiProviderError);
    assert.equal(error.diagnostics?.validationMessage, '[visitor content redacted]');
    assert.equal((error.diagnostics?.validationMessage?.length ?? 0) <= 240, true);
  }
});

await test('malformed and unexpected HTTP 400 error bodies do not interrupt safe error mapping', async () => {
  const malformed = providerFor([
    new Response('not-json', { status: 400, headers: { 'content-type': 'application/json' } }),
  ]);
  await assert.rejects(
    () => malformed.generateCompletion([{ role: 'user', content: 'test' }]),
    (error: unknown) => error instanceof GeminiProviderError && error.code === 'REQUEST_FAILED' && error.diagnostics === undefined,
  );

  const unexpected = providerFor([mockFetchResponse({ error: ['unexpected-shape'] }, 400)]);
  await assert.rejects(
    () => unexpected.generateCompletion([{ role: 'user', content: 'test' }]),
    (error: unknown) => error instanceof GeminiProviderError && error.code === 'REQUEST_FAILED' && error.status === 400 && error.diagnostics === undefined,
  );
});

await test('HTTP 429 maps to RATE_LIMITED error', async () => {
  const provider429 = providerFor([
    mockFetchResponse({ error: { code: 429, message: 'Resource exhausted' } }, 429),
  ]);

  await expectGeminiError(
    () => provider429.generateCompletion([{ role: 'user', content: 'test' }]),
    'RATE_LIMITED'
  );
});

await test('non-400 diagnostics classify only structured allowlisted provider metadata', async () => {
  const cases = [
    { label: 'structured 503', body: { error: { code: 503, status: 'UNAVAILABLE', message: 'PRIVATE_RAW_503_BODY' } }, status: 503, category: 'service_unavailable', structured: true, google: 'UNAVAILABLE' },
    { label: 'unstructured SDK 503', body: { message: 'PRIVATE_UNSTRUCTURED_503_BODY' }, status: 503, category: 'unknown', structured: false, google: 'UNKNOWN' },
    { label: 'structured 429', body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'PRIVATE_RAW_429_BODY' } }, status: 429, category: 'rate_limited', structured: true, google: 'RESOURCE_EXHAUSTED' },
    { label: 'structured authentication', body: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'PRIVATE_AUTH_BODY' } }, status: 401, category: 'authentication', structured: true, google: 'UNAUTHENTICATED' },
    { label: 'structured permission', body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'PRIVATE_PERMISSION_BODY' } }, status: 403, category: 'permission_denied', structured: true, google: 'PERMISSION_DENIED' },
    { label: 'malformed structured metadata', body: { error: { code: '503', status: 'PRIVATE_STATUS', message: 'PRIVATE_MALFORMED_BODY' } }, status: 503, category: 'unknown', structured: true, google: 'UNKNOWN' },
  ] as const;
  for (const item of cases) {
    const provider = providerFor([mockFetchResponse(item.body, item.status)]);
    try {
      await provider.generateCompletion([{ role: 'user', content: 'safe synthetic request' }]);
      assert.fail(`Expected ${item.label} error`);
    } catch (error) {
      assert(error instanceof GeminiProviderError);
      assert.equal(error.status, item.status);
      assert.equal(error.diagnostics?.errorCategory, item.category);
      assert.equal(error.diagnostics?.structuredErrorPresent, item.structured);
      assert.equal(error.diagnostics?.googleStatus, item.google);
      assert.equal(JSON.stringify(error.diagnostics).includes('PRIVATE_'), false);
      assert.equal(error.message.includes('PRIVATE_'), false);
    }
  }

  const missingMetadata = providerFor([mockFetchResponse({}, 503)]);
  await assert.rejects(() => missingMetadata.generateCompletion([{ role: 'user', content: 'safe' }]), (error: unknown) =>
    error instanceof GeminiProviderError && error.status === 503 && error.diagnostics?.errorCategory === 'unknown' && error.diagnostics.structuredErrorPresent === false);
});

await test('timeout remains classified as TIMEOUT without structured provider diagnostics', async () => {
  const hangingProvider = new GeminiProvider({ apiKey: 'test-key', model: 'gemini-2.5-flash', timeoutMs: 5, client: { models: { generateContent: () => new Promise(() => undefined) } } as never });
  await assert.rejects(() => hangingProvider.generateCompletion([{ role: 'user', content: 'safe timeout probe' }]), (error: unknown) =>
    error instanceof GeminiProviderError && error.code === 'TIMEOUT' && error.diagnostics === undefined);
});

await test('HTTP 500+ maps to UNAVAILABLE error', async () => {
  const provider503 = providerFor([
    mockFetchResponse({ error: { code: 503, message: 'Service unavailable' } }, 503),
  ]);

  await expectGeminiError(
    () => provider503.generateCompletion([{ role: 'user', content: 'test' }]),
    'UNAVAILABLE'
  );
});

await test('empty candidates in response throws INVALID_RESPONSE', async () => {
  const emptyProvider = providerFor([
    mockFetchResponse({ candidates: [] }),
  ]);

  await expectGeminiError(
    () => emptyProvider.generateCompletion([{ role: 'user', content: 'test' }]),
    'INVALID_RESPONSE'
  );
});

await test('safety finishReason maps to finishReason: "error"', async () => {
  const safetyProvider = providerFor([
    mockGeminiCompletion('blocked content', undefined, 'SAFETY'),
  ]);

  const result = await safetyProvider.generateCompletion([{ role: 'user', content: 'unsafe query' }]);
  assert.equal(result.finishReason, 'error');
});

await test('max tokens finishReason maps to finishReason: "length"', async () => {
  const lengthProvider = providerFor([
    mockGeminiCompletion('truncated content...', undefined, 'MAX_TOKENS'),
  ]);

  const result = await lengthProvider.generateCompletion([{ role: 'user', content: 'long query' }]);
  assert.equal(result.finishReason, 'length');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('');
console.log(`Gemini Provider Results: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  process.exit(1);
}
