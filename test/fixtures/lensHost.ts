import { mock } from 'node:test';

export class Position {
  constructor(readonly line: number, readonly character: number) {}
}
export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(line: number, column: number, last: number, length: number) {
    this.start = new Position(line, column);
    this.end = new Position(last, length);
  }
}

export const FoldingRangeKind = { Comment: 'comment' };
export const commands = {
  executeCommand: mock.fn<(command: string, uri: string, position?: Position) => unknown>(),
};
