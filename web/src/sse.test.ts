import { describe, expect, it } from 'vitest';
import { SseParser } from './sse';

describe('event-stream parser', () => {
  it('parses the server\'s framing: event + data blocks and keepalive comments', () => {
    const p = new SseParser();
    const evs = p.push('event: state\ndata: {"seq":1,"leaderName":"sam","state":null}\n\n: keepalive\n\nevent: state\ndata: {"seq":2}\n\n');
    expect(evs).toEqual([
      { event: 'state', data: '{"seq":1,"leaderName":"sam","state":null}' },
      { event: 'state', data: '{"seq":2}' },
    ]);
    expect(p.comments).toBe(1);
  });

  it('handles a block split across reads, CRLF, a CR split from its LF, and multi-line data', () => {
    const p = new SseParser();
    expect(p.push('event: sta')).toEqual([]);
    expect(p.push('te\r')).toEqual([]);
    expect(p.push('\ndata: {"a":')).toEqual([]);
    expect(p.push('1}\r\n')).toEqual([]);
    expect(p.push('data: x\r\n\r\n')).toEqual([{ event: 'state', data: '{"a":1}\nx' }]);
    expect(p.push('data:no-space\n\n')).toEqual([{ event: 'message', data: 'no-space' }]);
  });

  it('ignores unknown fields and never grows without limit', () => {
    const p = new SseParser();
    expect(p.push('id: 5\nretry: 10\nevent: state\ndata: 1\n\n')).toEqual([{ event: 'state', data: '1' }]);
    p.push('x'.repeat(70000));
    expect(p.push('\n\nevent: state\ndata: 2\n\n')).toEqual([{ event: 'state', data: '2' }]);
  });
});
