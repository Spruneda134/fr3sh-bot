import type { EaProvider, ClubVerification } from "../providers/ea.provider.js";
import type { ClubSnapshot, Match, PlayerMatchStats } from "../types/index.js";
import { divisionName } from "../divisions/divisions.js";

export interface InspectReport {
  platform: string;
  expectedClubId: string;
  expectedClubName: string;
  verification?: ClubVerification;
  currentDivision?: number;
  club?: ClubSnapshot;
  matches?: Match[];
  errors: Record<string, string>;
}

const MISSING = "—";
const show = (value: unknown): string => (value === undefined || value === null ? MISSING : String(value));

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

export async function collectInspectReport(
  provider: Pick<EaProvider, "verifyClub" | "getCurrentDivision" | "getClub" | "getRecentMatches">,
  target: { clubId: string; platform: string; clubName: string },
  limit = 5
): Promise<InspectReport> {
  const report: InspectReport = {
    platform: target.platform,
    expectedClubId: target.clubId,
    expectedClubName: target.clubName,
    errors: {}
  };
  try {
    report.verification = await provider.verifyClub(target.clubName);
  } catch (error) {
    report.errors.identity = message(error);
  }
  try {
    report.currentDivision = await provider.getCurrentDivision(target.clubName);
  } catch (error) {
    report.errors.division = message(error);
  }
  try {
    report.club = await provider.getClub();
  } catch (error) {
    report.errors.overallStats = message(error);
  }
  try {
    const matches = await provider.getRecentMatches();
    report.matches = [...matches].sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, limit);
  } catch (error) {
    report.errors.matches = message(error);
  }
  return report;
}

function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)));
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)];
}

function playerRow(player: PlayerMatchStats): string[] {
  const passes = player.passes === undefined && player.passAttempts === undefined
    ? MISSING
    : `${show(player.passes)}/${show(player.passAttempts)}`;
  const tackles = player.tackles === undefined && player.tackleAttempts === undefined
    ? MISSING
    : `${show(player.tackles)}/${show(player.tackleAttempts)}`;
  return [
    `${player.username} (${player.playerId})`,
    show(player.position),
    player.rating === undefined ? MISSING : player.rating.toFixed(1),
    show(player.goals),
    show(player.assists),
    show(player.shots),
    passes,
    player.passCompletionPercentage === undefined ? MISSING : `${player.passCompletionPercentage}%`,
    tackles,
    show(player.interceptions),
    show(player.saves),
    show(player.goalsConceded),
    player.cleanSheet === undefined ? MISSING : player.cleanSheet ? "yes" : "no",
    player.playerOfTheMatch === undefined ? MISSING : player.playerOfTheMatch ? "yes" : "no",
    show(player.redCards),
    show(player.secondsPlayed)
  ];
}

const playerHeaders = ["Player (ID)", "Pos", "Rtg", "G", "A", "Sh", "Pass ok/att", "Acc", "Tkl ok/att", "Int", "Sv", "GC", "CS", "MOTM", "RC", "Secs"];

export function renderInspectReport(report: InspectReport): string {
  const out: string[] = [];
  const heading = (title: string) => out.push("", title, "=".repeat(title.length));

  heading("CLUB IDENTITY");
  const verification = report.verification;
  if (verification?.identity) {
    out.push(`Name:      ${verification.identity.name}`);
    out.push(`Club ID:   ${verification.identity.clubId}`);
    out.push(`Platform:  ${verification.identity.platform}`);
    out.push(`Region ID: ${show(verification.identity.regionId)}   Team ID: ${show(verification.identity.teamId)}`);
  } else {
    out.push(`Club ID:   ${report.expectedClubId}`, `Platform:  ${report.platform}`);
  }
  out.push(verification?.verified
    ? `Status:    VERIFIED as "${report.expectedClubName}"`
    : `Status:    NOT VERIFIED${verification?.reason ? ` — ${verification.reason}` : report.errors.identity ? ` — ${report.errors.identity}` : ""}`);
  const label = (raw: number | undefined) => raw === undefined ? MISSING : `${divisionName(raw) ?? "unrecognised"} (raw EA ${raw})`;
  out.push(`Division:  current ${label(report.currentDivision)}, best ${label(report.club?.highestDivision)}   Season: ${MISSING} (not exposed by the API)`);
  if (report.errors.division) out.push(`Division lookup failed: ${report.errors.division}`);

  heading("OVERALL STATISTICS (clubs/overallStats)");
  if (report.club) {
    const c = report.club;
    out.push(...table(["Stat", "Value"], [
      ["Games played", show(c.gamesPlayed)],
      ["Wins / Draws / Losses", `${show(c.wins)} / ${show(c.draws)} / ${show(c.losses)}`],
      ["Goals for / against", `${show(c.goalsFor)} / ${show(c.goalsAgainst)}`],
      ["Win streak", show(c.winStreak)],
      ["Unbeaten streak", show(c.unbeatenStreak)],
      ["Skill rating", show(c.skillRating)],
      ["Promotions / Relegations", `${show(c.promotions)} / ${show(c.relegations)}`],
      ["Clean sheets", `${MISSING} (not provided by this endpoint)`]
    ]));
  } else {
    out.push(`Unavailable${report.errors.overallStats ? `: ${report.errors.overallStats}` : "."}`);
  }

  heading(`RECENT MATCHES (newest first, up to 5)`);
  if (!report.matches) {
    out.push(`Unavailable${report.errors.matches ? `: ${report.errors.matches}` : "."}`);
  } else if (report.matches.length === 0) {
    out.push("EA returned no matches.");
  } else {
    out.push(...table(["#", "Date (UTC)", "Opponent", "Score", "Result", "Type", "Match ID"], report.matches.map((m, i) => [
      String(i + 1),
      m.completedAt.replace("T", " ").slice(0, 16),
      m.opponentName,
      `${m.clubScore}-${m.opponentScore}`,
      m.result.toUpperCase(),
      m.competitionType,
      m.id
    ])));
    for (const [i, m] of report.matches.entries()) {
      out.push("", `#${i + 1} vs ${m.opponentName} ${m.clubScore}-${m.opponentScore} (${m.result}, ${m.competitionType}) — player statistics`);
      out.push(...(m.playerStats.length === 0 ? ["  No player statistics returned."] : table(playerHeaders, m.playerStats.map(playerRow)).map((l) => `  ${l}`)));
    }
    out.push("", `"${MISSING}" = not provided by EA (never treated as 0). Interceptions come from community-decoded event 6.`);
  }
  return out.join("\n");
}
