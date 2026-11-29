// A minimal text/event-stream parser for streams read with fetch() (EventSource cannot send the Authorization header, and
// the token must never go in a URL). Handles events split across reads, CRLF line ends, multi-line data and comments.
export interface SseEvent {
  event: string;
  data: string;
}

export class SseParser {
  private buf = '';
  private event = '';
  private data: string[] = [];
  /** Comment lines seen (": keepalive"). */
  comments = 0;

  push(chunk: string): SseEvent[] {
    const out: SseEvent[] = [];
    this.buf += chunk;
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buf);
      if (!m) break;
      // a lone '\r' at the very end may be the first half of '\r\n': wait for the next chunk
      if (m[0] === '\r' && m.index === this.buf.length - 1) break;
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      if (line === '') {
        if (this.data.length) out.push({ event: this.event || 'message', data: this.data.join('\n') });
        this.event = '';
        this.data = [];
        continue;
      }
      if (line.charAt(0) === ':') {
        this.comments++;
        continue;
      }
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      let value = i < 0 ? '' : line.slice(i + 1);
      if (value.charAt(0) === ' ') value = value.slice(1);
      if (field === 'event') this.event = value;
      else if (field === 'data') this.data.push(value);
    }
    // a runaway line (a proxy sending garbage) must not grow without limit
    if (this.buf.length > 64 * 1024) this.buf = '';
    return out;
  }
}
