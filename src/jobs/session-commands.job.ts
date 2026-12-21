import type { BotRepository, GamingSessionCommand } from "../database/repository.js";
import type { Env } from "../config/env.js";
import type { PollMatchesJob } from "./poll-matches.job.js";
import { SessionsService } from "../services/sessions.service.js";

type SessionRepository = BotRepository & Required<Pick<BotRepository,
  "getGamingSessionCommands" | "acknowledgeGamingSessionCommand" | "getGamingSession" | "saveManualSession">>;

export class SessionCommandsJob {
  private readonly repository: SessionRepository;

  constructor(
    repository: BotRepository,
    private readonly poll: PollMatchesJob,
    private readonly workerId: string,
    private readonly env: Pick<Env, "ACTIVE_SESSION_TIMEOUT_MINUTES">,
    private readonly logger: { warn: (fields: Record<string, unknown>, message: string) => void }
  ) {
    if (!repository.getGamingSessionCommands || !repository.acknowledgeGamingSessionCommand
      || !repository.getGamingSession || !repository.saveManualSession) {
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
    const sessions = new SessionsService(this.env.ACTIVE_SESSION_TIMEOUT_MINUTES);
    const state = await this.repository.getState();
    if (!state) throw new Error("Cannot process a session command without a baseline.");

    if (command.commandType === "start_session") {
      const session = sessions.activateManual(state.session, now, state.session?.active ? state.session.startAt : command.requestedAt);
      if (command.sessionId && command.sessionId !== session.id) throw new Error("The session selected for starting has changed.");
      await this.acknowledge(command, "processing", { sessionId: session.id });
      await this.repository.saveManualSession(session, this.workerId);
      await this.repository.saveState({ mode: "ACTIVE" });
      this.poll.setManualPolling(true, state.lastDetectedMatchAt, now);
      let detail = "Manual active mode applied and an immediate poll requested.";
      try {
        const result = await this.poll.run(now);
        if (result.busy || result.backoffUntil) detail = "Manual active mode applied; polling is deferred until the current cycle or backoff ends.";
      } catch (error) {
        detail = "Manual active mode applied; the immediate poll failed and will be retried by the scheduler.";
        this.logger.warn({ err: error, commandId: command.id }, detail);
      }
      await this.acknowledge(command, "applied", { sessionId: session.id, manualStartedAt: session.manualStartedAt,
        sessionBoundaryAt: session.sessionBoundaryAt, detail });
      return true;
    }

    if (command.commandType === "return_to_automatic") {
      const session = sessions.deactivateManual(state.session, now);
      if (session) await this.repository.saveManualSession(session, this.workerId);
      this.poll.setManualPolling(false, state.lastDetectedMatchAt, now);
      await this.repository.saveState({ mode: this.poll.currentMode });
      await this.acknowledge(command, "applied", { sessionId: session?.id, detail: "Automatic polling restored without closing the session." });
      return true;
    }

    let session = command.sessionId ? await this.repository.getGamingSession(command.sessionId)
      : state.session?.active ? state.session : undefined;
    if (command.sessionId && !session) throw new Error("The session selected for finalization no longer exists.");
    const wasManual = command.wasManual ?? Boolean(session?.manualActive);
    if (session) {
      await this.acknowledge(command, "processing", { sessionId: session.id, wasManual });
      if (session.active && !session.manualActive) {
        session = sessions.activateManual(session, now, session.startAt);
        await this.repository.saveManualSession(session, this.workerId);
      }
    }

    if (!session || session.active) {
      try {
        const result = await this.poll.run(now);
        if (result.busy) throw new Error("Final synchronization could not run because another poll is active.");
        if (result.backoffUntil) throw new Error(`Final synchronization deferred by EA backoff until ${result.backoffUntil}.`);
      } catch (error) {
        if (session && !wasManual) {
          const current = await this.repository.getState();
          if (current?.session?.id === session.id && current.session.active) {
            const restored = sessions.deactivateManual(current.session, now);
            if (restored) await this.repository.saveManualSession(restored, this.workerId);
            this.poll.setManualPolling(false, current.lastDetectedMatchAt, now);
            await this.repository.saveState({ mode: this.poll.currentMode });
          }
        }
        await this.acknowledge(command, "failed", { sessionId: session?.id,
          detail: error instanceof Error ? error.message : "Final synchronization failed." });
        return true;
      }
      if (!session) {
        const afterSync = await this.repository.getState();
        session = afterSync?.session?.active ? afterSync.session : undefined;
        if (session) await this.acknowledge(command, "processing", { sessionId: session.id, wasManual: Boolean(session.manualActive) });
      }
    }
    if (session) await this.poll.finalizeSession(session.id, this.workerId, now);
    const after = await this.repository.getState();
    const activeManual = Boolean(after?.session?.active && after.session.manualActive);
    if (activeManual) throw new Error("A manual session is still active; finalization acknowledgement is deferred.");
    this.poll.setManualPolling(activeManual, after?.lastDetectedMatchAt, now);
    await this.repository.saveState({ mode: this.poll.currentMode });
    await this.acknowledge(command, "applied", { sessionId: session?.id,
      detail: "Final synchronization and session finalization completed; recap publication remains subject to existing safeguards." });
    return true;
  }
}
