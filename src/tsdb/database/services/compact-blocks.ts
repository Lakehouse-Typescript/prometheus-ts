import type { DatabaseCompactBlocksContext } from '../runtime.js';
import type { PrometheusBlock } from '../../prometheus-block.js';

export class DatabaseCompactBlocksService {
  constructor(private readonly runtime: DatabaseCompactBlocksContext) {}
  async compactBlocks(includeSeries: boolean): Promise<readonly PrometheusBlock[]> {
    if (!this.runtime.state.maintenanceNeeded && !this.runtime.state.exemplarCheckpointNeeded && !this.runtime.state.walCheckpointNeeded) {return Object.freeze([]);}
    const state = await this.runtime.compactPlanning.prepareCompactionSnapshot(includeSeries);
    await this.runtime.compactPlanning.prepareBlockRewritePlan(state);
    await this.runtime.compactPlanning.applyCompactionDeletions(state);
    await this.runtime.compactCandidates.collectHeadCompactionCandidates(state);
    await this.runtime.compactCandidates.expandBlockRewriteWindows(state);
    this.runtime.compactWrite.prepareCompactionRetention(state);
    try {
      await this.runtime.compactWindowSamples.collectRewrittenWindowSamples(
        state,
        (minTime) => this.runtime.compactWrite.writeCompactionCandidateBlocks(
          state, [minTime],
        ),
      );
      await this.runtime.compactWrite.writeCompactionCandidateBlocks(state);
      await this.runtime.compactRetention.selectRetainedCompactionBlocks(state);
      await this.runtime.compactWal.prepareWalRetentionState(state);
      return await this.runtime.compactCommit.commitCompactionState(state);
    } catch (error) {
      if (!state.stateCommitted) {await this.runtime.compactCommit.recoverCompactionState(state);}
      this.runtime.state.maintenanceNeeded = true;
      throw error;
    } finally {
      state.releaseCommitGate?.();
      if (state.preparedWalReplacement !== undefined) {
        let preservePreparedReplacement = false;
        try {
          preservePreparedReplacement = (await this.runtime.storageState.readCompactionCommitJournal())
            ?.walReplacementStage !== undefined;
        } catch {
          preservePreparedReplacement = true;
        }
        if (!preservePreparedReplacement) {
          await this.runtime.state.wal.discardPreparedReplacement(state.preparedWalReplacement).catch(() => undefined);
        }
      }
    }
  }
}
