// Reassembles newline-delimited messages from arbitrary serial chunks.
// Serial reads can split a message across chunks or deliver several at once.

export interface LineBufferResult {
  lines: string[];
  overflowed: number; // lines dropped for exceeding maxLength
}

export class LineBuffer {
  private partial = '';
  private discarding = false;

  constructor(private readonly maxLength = 512) {}

  push(chunk: string): LineBufferResult {
    const lines: string[] = [];
    let overflowed = 0;
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk.charCodeAt(i) !== 10) continue; // '\n'
      const piece = chunk.slice(start, i);
      start = i + 1;
      if (this.discarding) {
        this.discarding = false;
        this.partial = '';
        continue;
      }
      const line = (this.partial + piece).replace(/\r$/, '');
      this.partial = '';
      if (line.length > this.maxLength) overflowed++;
      else if (line.trim().length > 0) lines.push(line);
    }
    if (start < chunk.length && !this.discarding) {
      this.partial += chunk.slice(start);
      if (this.partial.length > this.maxLength) {
        // Never grow without bound on a stream with no newlines.
        this.partial = '';
        this.discarding = true;
        overflowed++;
      }
    }
    return { lines, overflowed };
  }

  reset(): void {
    this.partial = '';
    this.discarding = false;
  }
}
