/** A chain's clock runs behind the gateway's until its next block. */
const TOO_EARLY = "AttestationFromFuture";
const ATTEMPTS = 40;
const PAUSE_MS = 2_000;

/** Repeats `attempt` while the target chain says that the attestation lies in its future. */
export async function whenDue<T>(
  attempt: () => Promise<T>,
  pause = () => new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS)),
): Promise<T> {
  for (let left = ATTEMPTS; ; left--) {
    try {
      return await attempt();
    } catch (error) {
      const early = error instanceof Error && error.message.includes(TOO_EARLY);
      if (!early || left === 1) throw error;
      await pause();
    }
  }
}
