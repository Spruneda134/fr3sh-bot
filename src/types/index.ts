export type MatchResult = "win" | "draw" | "loss";
export type CompetitionType = "league" | "playoff" | "friendly";

export interface ClubSnapshot {
  clubId: string;
  name: string;
  division?: number;
  season?: number;
  gamesPlayed?: number;
  wins?: number;
  draws?: number;
  losses?: number;
  goalsFor?: number;
  goalsAgainst?: number;
  cleanSheets?: number;
  highestDivision?: number;
  winStreak?: number;
  unbeatenStreak?: number;
  skillRating?: number;
  promotions?: number;
  relegations?: number;
}

export interface PlayerMatchStats {
  playerId: string;
  username: string;
  position?: string;
  goals?: number;
  assists?: number;
  rating?: number;
  shots?: number;
  passAttempts?: number;
  /** Completed passes. */
  passes?: number;
  passCompletionPercentage?: number;
  tackleAttempts?: number;
  /** Successful tackles. */
  tackles?: number;
  interceptions?: number;
  saves?: number;
  goalsConceded?: number;
  cleanSheet?: boolean;
  playerOfTheMatch?: boolean;
  redCards?: number;
  secondsPlayed?: number;
  penaltySaves?: number;
}

export interface Match {
  id: string;
  completedAt: string;
  opponentName: string;
  opponentId?: string;
  clubScore: number;
  opponentScore: number;
  result: MatchResult;
  competitionType: CompetitionType;
  completed: boolean;
  forfeitedByClub?: boolean;
  forfeitedByOpponent?: boolean;
  playerStats: PlayerMatchStats[];
  raw: unknown;
}

export interface DetectedEvent {
  id: string;
  type: string;
  priority: 1 | 2 | 3 | 4 | 5;
  matchId?: string;
  data: Record<string, unknown>;
}

export interface GamingSession {
  id: string;
  startAt: string;
  endAt?: string;
  active: boolean;
  matchIds: string[];
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  cleanSheets: number;
  recapQueued: boolean;
}
