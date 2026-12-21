export type MatchResult = "win" | "draw" | "loss";
export type CompetitionType = "league" | "playoff" | "friendly";

export interface ClubSnapshot {
  clubId: string;
  name: string;
  division?: number;
  divisionSource?: string;
  divisionObservedAt?: string;
  divisionCalendar?: string;
  divisionObservation?: {
    source: string;
    observedAt: string;
    rawDivision?: number;
    valid: boolean;
    error?: string;
  };
  season?: number;
  gamesPlayed?: number;
  leagueMatches?: number;
  playoffMatches?: number;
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

/** EA member totals have an unverified historical scope and are not local match totals. */
export interface EaMemberStats {
  gamertag: string;
  characterName?: string;
  appearances?: number;
  goals?: number;
  assists?: number;
  averageRating?: number;
  playerOfTheMatch?: number;
  cleanSheetsDefender?: number;
  cleanSheetsGoalkeeper?: number;
  winRate?: number;
  shotSuccessRate?: number;
  passesMade?: number;
  passSuccessRate?: number;
  tacklesMade?: number;
  tackleSuccessRate?: number;
  redCards?: number;
  proPosition?: number;
  favoritePosition?: string;
  proOverall?: number;
  /** Original EA member fields, retained for inspection without assigning unverified semantics. */
  raw?: Record<string, unknown>;
}

export interface PlayerMatchStats {
  playerId: string;
  username: string;
  position?: string;
  /** Position observed for this specific match, not the player's latest profile position. */
  matchPosition?: string;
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
  matchSource?: "ea" | "json" | "mock" | "unknown";
  /** True only when the source explicitly identifies this instant as match completion time. */
  completedAtVerified?: boolean;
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
  /** Persisted manual override. When true inactivity expiry is disabled. */
  manualActive?: boolean;
  manualStartedAt?: string;
  manualStartedBy?: string;
  sessionBoundaryAt?: string;
  matchIds: string[];
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  cleanSheets: number;
  recapQueued: boolean;
  coverageIncomplete?: boolean;
}
