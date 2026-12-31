export type QueryLimiter = <T>(task: () => PromiseLike<T> | T) => Promise<T>;

/**
 * Caps how many database queries a request can have in flight at once.
 * Prisma queues on the pg pool when every query starts in parallel; keeping
 * the per-request fan-out small avoids exhausting a small DATABASE_POOL_MAX.
 */
export function createQueryLimiter(maxConcurrent = 2): QueryLimiter {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError("maxConcurrent must be a positive integer");
  }

  let active = 0;
  const waiting: Array<() => void> = [];

  return function limit<T>(task: () => PromiseLike<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        Promise.resolve()
          .then(task)
          .then(
            (value) => {
              active -= 1;
              waiting.shift()?.();
              resolve(value);
            },
            (error: unknown) => {
              active -= 1;
              waiting.shift()?.();
              reject(error);
            },
          );
      };

      if (active < maxConcurrent) {
        run();
      } else {
        waiting.push(run);
      }
    });
  };
}
