import type { IncidentSeverity, OperationalIncident } from "./types.js";

export function severityRank(severity: IncidentSeverity): number {
  return { informational: 0, warning: 1, high: 2, critical: 3 }[severity];
}

export function shouldNotify(incident: OperationalIncident, minimum: IncidentSeverity, cooldownMinutes: number, lastSentAt?: string, now = new Date()): boolean {
  if (severityRank(incident.severity) < severityRank(minimum)) return false;
  if (!lastSentAt) return true;
  const elapsed = now.getTime() - Date.parse(lastSentAt);
  return Number.isFinite(elapsed) && elapsed >= cooldownMinutes * 60_000;
}

export function retryDelayMs(attemptCount: number): number {
  return Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attemptCount - 1));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char] ?? char);
}

export function renderIncidentEmail(incident: OperationalIncident, timezone: string): { subject: string; html: string; text: string } {
  const severity = incident.severity.toUpperCase();
  const status = incident.status === "resolved" ? "RECOVERED" : incident.status.toUpperCase();
  const format = (value: string) => new Intl.DateTimeFormat("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  const subject = `[Fr3sh FC] ${incident.status === "resolved" ? "RECOVERED" : severity} — ${incident.title}`;
  const action = incident.category === "x_authorization"
    ? "Reauthorize with npm run bot:auth, then verify access with npm run bot:check-api."
    : incident.category === "x_publication_uncertain"
      ? "Check the X account timeline before changing or retrying the affected queue item."
      : incident.category === "ea_connectivity"
        ? "Check EA endpoint availability and wait for a successful polling cycle."
        : incident.category === "database_connectivity"
          ? "Restore Supabase connectivity; state and incident recording may be unavailable until recovery."
          : "Review the latest worker diagnostics and restore the affected subsystem.";
  const text = [
    "Fr3sh FC Bot",
    `${status}: ${incident.title}`,
    `Incident reference: ${incident.id}`,
    `Severity: ${severity}`,
    `Affected service: ${incident.service}`,
    `First occurrence: ${format(incident.firstOccurrenceAt)} (${timezone})`,
    `Latest occurrence: ${format(incident.latestOccurrenceAt)} (${timezone})`,
    `Description: ${incident.description}`,
    `Recommended action: ${action}`,
  ].join("\n");
  const html = `<main><h1>Fr3sh FC Bot</h1><h2>${escapeHtml(status)}: ${escapeHtml(incident.title)}</h2><dl>` +
    `<dt>Incident reference</dt><dd>${escapeHtml(incident.id)}</dd>` +
    `<dt>Severity</dt><dd>${escapeHtml(severity)}</dd>` +
    `<dt>Current status</dt><dd>${escapeHtml(status)}</dd>` +
    `<dt>Affected service</dt><dd>${escapeHtml(incident.service)}</dd>` +
    `<dt>First occurrence</dt><dd>${escapeHtml(format(incident.firstOccurrenceAt))} (${escapeHtml(timezone)})</dd>` +
    `<dt>Latest occurrence</dt><dd>${escapeHtml(format(incident.latestOccurrenceAt))} (${escapeHtml(timezone)})</dd>` +
    `</dl><p>${escapeHtml(incident.description)}</p><h3>Recommended action</h3><p>${escapeHtml(action)}</p></main>`;
  return { subject, html, text };
}
