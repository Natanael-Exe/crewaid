import type { Prisma } from '@prisma/client';

/** Far beyond any real approval chain; only a corrupt cycle could reach it. */
const MAX_CHAIN = 64;

/**
 * The runs a message steered at this turn may name: this run, then each run it
 * continues (`resumesRunId`), newest first (D-248).
 *
 * A message is aimed at the run that was working when it arrived. If that run
 * then stopped for an approval before a step boundary could take the message,
 * the continuation that answers the approval is the turn still working, so it
 * takes the message — rather than leaving it for a run after this one, which
 * would answer it only once the approved work it was meant to steer is done.
 */
export async function steeringTargets(
  tx: Prisma.TransactionClient,
  scope: { readonly userId: string; readonly botId: string; readonly runId: string },
): Promise<readonly string[]> {
  const targets = [scope.runId];
  let current = scope.runId;
  while (targets.length < MAX_CHAIN) {
    const run = await tx.agentTurn.findFirst({
      where: { id: current, botId: scope.botId, bot: { userId: scope.userId } },
      select: { resumesRunId: true },
    });
    const next = run?.resumesRunId ?? null;
    if (next === null || targets.includes(next)) break;
    targets.push(next);
    current = next;
  }
  return targets;
}
