import type { BotRepository, GamingSessionCommand } from "../database/repository.js";
import type { PollMatchesJob } from "./poll-matches.job.js";

type SessionRepository = BotRepository & Required<Pick<BotRepository,
  "getGamingSessionCommands" | "acknowledgeGamingSessionCommand" | "getGamingSession">>;

export class SessionCommandsJob {
  private readonly repository: SessionRepository;

  constructor(
    repository: BotRepository,
    private readonly poll: PollMatchesJob,
    private readonly workerId: string,
    private readonly logger: { warn: (fields: Record<string, unknown>, message: string) => void }
  ) {
    if (!repository.getGamingSessionCommands || !repository.acknowledgeGamingSessionCommand
      || !repository.getGamingSession) {
      throw new Error("The repository does not support manual session commands.");
    }
    this.repository = repository as SessionRepository;
  }

  private async acknowledge(command: GamingSessionCommand, status: "processing" | "applied" | "failed",
    extra: { sessionId?: string; wasManual?: boolean; manualStartedAt?: string; sessionBoundaryAt?: string; detail?: string } = {}) {
    const acknowledged = await this.repository.acknowledgeGamingSessionCommand({
      commandId: command.id, commandType: command.commandType, workerId: this.workerId, status, ...extra
    });
    if (!acknowledged) throw new Error(`Session command ${command.id} could not be acknowledged.`);
  }

  async run(at?: Date): Promise<boolean> {
    const [command] = await this.repository.getGamingSessionCommands();
    if (!command) return false;
    await this.poll.waitForIdle();
    const now = at ?? new Date();
    await this.acknowledge(command, "processing");
    const state = await this.repository.getState();
    if (!state) throw new Error("Cannot process a session command without a baseline.");

    if (command.commandType === "start_session") {
      try {
        const result = await this.poll.run(now);
        if (result.busy) throw new Error("Synchronization could not run because another poll is active.");
        if (result.backoffUntil) throw new Error(`Synchronization deferred by EA backoff until ${result.backoffUntil}.`);
        if (result.snapshotError || result.memberSyncFailed) throw new Error("EA synchronization was incomplete.");
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Synchronization failed.";
        this.logger.warn({ err: error, commandId: command.id }, "Session start synchronization failed");
        await this.acknowledge(command, "failed", { detail });
        const current = await this.repository.getState();
        this.poll.setPollingState(current?.lastDetectedMatchAt, current?.pollBoostAt, now);
        return true;
      }
      await this.acknowledge(command, "applied", { detail: "Synchronization completed; active polling is temporary and automatic session detection remains enabled." });
      const current = await this.repository.getState();
      this.poll.setPollingState(current?.lastDetectedMatchAt, current?.pollBoostAt, now);
      await this.repository.saveState({ mode: this.poll.currentMode });
      return true;
    }

    if (command.commandType === "return_to_automatic") {
      await this.acknowledge(command, "applied", { detail: "Automatic polling is already enabled." });
      const current = await this.repository.getState();
      this.poll.setPollingState(current?.lastDetectedMatchAt, current?.pollBoostAt, now);
      await this.repository.saveState({ mode: this.poll.currentMode });
      return true;
    }

    let session = command.sessionId ? await this.repository.getGamingSession(command.sessionId)
      : state.session?.active ? state.session : undefined;
    if (command.sessionId && !session) throw new Error("The session selected for finalization no longer exists.");
    if (session) {
      await this.acknowledge(command, "processing", { sessionId: session.id });
    }

    if (!session || session.active) {
      try {
        const result = await this.poll.run(now, { preserveSessionId: session?.id });
        if (result.busy) throw new Error("Final synchronization could not run because another poll is active.");
        if (result.backoffUntil) throw new Error(`Final synchronization deferred by EA backoff until ${result.backoffUntil}.`);
        if (result.snapshotError || result.memberSyncFailed) throw new Error("Final EA synchronization was incomplete.");
      } catch (error) {
        await this.acknowledge(command, "failed", { sessionId: session?.id,
          detail: error instanceof Error ? error.message : "Final synchronization failed." });
        return true;
      }
      if (!session) {
        const afterSync = await this.repository.getState();
        session = afterSync?.session?.active ? afterSync.session : undefined;
        if (session) await this.acknowledge(command, "processing", { sessionId: session.id });
      }
    }
    if (session) await this.poll.finalizeSession(session.id, this.workerId, now);
    await this.acknowledge(command, "applied", { sessionId: session?.id,
      detail: "Final synchronization and session finalization completed; recap publication remains subject to existing safeguards." });
    const after = await this.repository.getState();
    this.poll.setPollingState(after?.lastDetectedMatchAt, after?.pollBoostAt, now);
    await this.repository.saveState({ mode: this.poll.currentMode });
    return true;
  }
}
