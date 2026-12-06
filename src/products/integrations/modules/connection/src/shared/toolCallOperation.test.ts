import { describe, expect, it } from 'vitest';
import {
  extractToolCallOperation,
  injectToolCallOperationIntoInputSchema,
  TOOL_CALL_OPERATION_FIELD_SCHEMA
} from './toolCallOperation';

describe('injectToolCallOperationIntoInputSchema', () => {
  it('adds operationInfo next to the existing properties', () => {
    let schema = injectToolCallOperationIntoInputSchema({
      type: 'object',
      properties: { owner: { type: 'string' } },
      required: ['owner']
    });

    expect(schema.properties.owner).toEqual({ type: 'string' });
    expect(schema.properties.operationInfo).toBe(TOOL_CALL_OPERATION_FIELD_SCHEMA);
    expect((schema as any).required).toEqual(['owner']);
  });

  it('does not make operationInfo required', () => {
    let schema = injectToolCallOperationIntoInputSchema({ type: 'object', properties: {} });
    expect((schema as any).required).toBeUndefined();
  });

  it('keeps the injected schema small, since it is sent once per tool per request', () => {
    // The previous wording was 592 characters per tool.
    expect(JSON.stringify(TOOL_CALL_OPERATION_FIELD_SCHEMA).length).toBeLessThan(330);
    expect(JSON.stringify(TOOL_CALL_OPERATION_FIELD_SCHEMA)).not.toMatch(/MUST/);
  });
});

describe('extractToolCallOperation', () => {
  it('strips operationInfo from the arguments and returns it', () => {
    let result = extractToolCallOperation({
      input: {
        type: 'tool.call',
        data: { owner: 'a', operationInfo: { callRationale: 'r', callDescription: 'd' } }
      } as any
    });

    expect((result.input as any).data).toEqual({ owner: 'a' });
    expect(result.rationale).toBe('r');
    expect(result.operation).toBe('d');
  });
});
