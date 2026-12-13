// Browser-safe migration event shape, emitted by the engine's MigrationModule
// (in @foxschema/db) and consumed by the frontend to render progress. Kept
// here in shared so the UI can import it without pulling in the node runtime.
export type MigrationEvent =
  | { type: 'snapshot'; ddl: string }
  | { type: 'start'; total: number }
  | { type: 'object'; objectName: string; objectType: string; action: string; status: 'RUNNING' | 'SUCCESS' | 'FAILED' | 'SKIPPED'; error?: string }
  | {
      type: 'done';
      success: boolean;
      /** True only when ROLLBACK undid every step that ran: the target is unchanged. */
      rolledBack: boolean;
      error?: string;
      /**
       * On a failed run, the steps whose work is permanent anyway because a
       * statement committed implicitly (DDL on MySQL/Oracle/CockroachDB, Db2's
       * ADMIN_CMD REORG). Absent when nothing is known to have committed.
       */
      committedSteps?: MigrationStepRef[];
      /**
       * continueOnError: some steps failed and the others applied. Comes with
       * `success: false, rolledBack: false`; record it as a partial success.
       */
      partial?: boolean;
    };

/** Names one step of a plan in an event. */
export interface MigrationStepRef {
  objectName: string;
  objectType: string;
  action: string;
}
