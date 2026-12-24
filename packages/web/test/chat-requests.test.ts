import assert from 'node:assert/strict';
import { it } from 'node:test';

import { invalidationsFor } from '../src/lib/invalidate.ts';

it('授权与提问变化时刷新对话和左栏待处理数', () => {
  const keys = invalidationsFor({ seq: 1, entityType: 'system', entityId: 't', type: 'chat_request.updated', payload: { threadId: 't', requestId: 'r' }, createdAt: '' } as never);
  assert.deepEqual([...keys].sort(), ['overview', 'thread:t']);
});
