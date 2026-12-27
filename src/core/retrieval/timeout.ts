// A model or a vector index that does not answer must cost a search a few seconds, not the search itself.

/** How long a search waits for the embedder and the vector index together, and again for the reranker. */
export const MODEL_TIMEOUT_MS = 4000;

export class TooSlow extends Error {
  /** The call that was given up on, where somebody must know if it still takes effect. */
  readonly landed?: Promise<unknown> | undefined;

  constructor(message: string, landed?: Promise<unknown>) {
    super(message);
    this.landed = landed;
  }
}

/** The answer, or TooSlow after `ms`. What still comes later is ignored. 0 waits for as long as it takes. */
export async function inTime<T>(ms: number, work: () => Promise<T>): Promise<T> {
  if (ms <= 0) return work();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TooSlow(`No answer within ${ms} ms.`)), ms);
  });
  try {
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
  }
}
