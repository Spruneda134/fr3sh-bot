import type { GamingSession, Match } from "../types/index.js";

export class SessionsService {
  constructor(private readonly timeoutMinutes: number) {}

  update(session: GamingSession | undefined, match: Match, now: Date, preserveOpenSession = false): GamingSession {
    const completedAt = new Date(match.completedAt).getTime();
    const withinActiveWindow = now.getTime() - completedAt >= 0
      && now.getTime() - completedAt <= this.timeoutMinutes * 60_000;
    if (!withinActiveWindow && !preserveOpenSession) return session ?? this.emptySession(match.completedAt);
    if (!session?.active) return this.addToEmpty(match, now);

    const lastActivity = session.endAt ? new Date(session.endAt).getTime() : now.getTime();
    if (!preserveOpenSession && now.getTime() - lastActivity > this.timeoutMinutes * 60_000) return this.addToEmpty(match, now);
    return this.addMatch(session, match, now);
  }

  expire(session: GamingSession | undefined, now: Date): GamingSession | undefined {
    if (!session?.active) return session;
    const lastActivity = new Date(session.endAt ?? session.startAt).getTime();
    if (now.getTime() - lastActivity >= this.timeoutMinutes * 60_000) {
      return { ...session, active: false, endAt: new Date(lastActivity).toISOString() };
    }
    return session;
  }

  private emptySession(startAt: string): GamingSession {
    return { id: `session-${startAt}`, startAt, active: true, matchIds: [], wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0, cleanSheets: 0, recapQueued: false };
  }

  private addToEmpty(match: Match, now: Date): GamingSession {
    return this.addMatch(this.emptySession(match.completedAt), match, now);
  }

  private addMatch(session: GamingSession, match: Match, now: Date): GamingSession {
    if (session.matchIds.includes(match.id)) return session;
    return {
      ...session,
      active: true,
      endAt: now.toISOString(),
      matchIds: [...session.matchIds, match.id],
      wins: session.wins + (match.result === "win" ? 1 : 0),
      draws: session.draws + (match.result === "draw" ? 1 : 0),
      losses: session.losses + (match.result === "loss" ? 1 : 0),
      goalsFor: session.goalsFor + match.clubScore,
      goalsAgainst: session.goalsAgainst + match.opponentScore,
      cleanSheets: session.cleanSheets + (match.opponentScore === 0 ? 1 : 0)
    };
  }
}
