/**
 * Serial async admission boundary.
 *
 * All public engine handlers funnel through this queue. That makes the
 * read-check-reserve-dispatch sequence atomic with respect to concurrent
 * asynchronous callers: the second caller cannot observe quota/exposure/cash
 * until the first caller has reserved and dispatched its command.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  runExclusive<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(operation, operation);
    // Keep the queue alive even when an operation throws.
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
