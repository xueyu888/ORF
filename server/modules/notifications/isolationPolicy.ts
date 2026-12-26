import { archivedTargets, legacyArchiveLinkPattern, legacyNotificationKindPattern } from "@orf/contracts/types/orf";
import { escapeLiteral } from "pg";
import { notificationResourceVisibleSql } from "./resourceAccess";

// Apply the same archive boundary before SQL search, previews and attachment lookups.
const archivedTargetLiterals = [...archivedTargets].map(escapeLiteral).join(", ");
export function archivedChatNotificationSql(alias: "m" | "cm" | "ct") {
  const metadata = `${alias}.system_metadata`;
  return `COALESCE(${alias}.source = 'system' AND (
    ${metadata}->>'kind' ~ ${escapeLiteral(legacyNotificationKindPattern.source)}
    OR ${metadata}->>'targetHref' ~ ${escapeLiteral(legacyArchiveLinkPattern.source)}
    OR ${metadata}->>'targetType' IN (${archivedTargetLiterals})
    OR ${metadata}->>'replyTargetType' IN (${archivedTargetLiterals})
    OR ${metadata}#>>'{metadata,targetType}' IN (${archivedTargetLiterals})
  ), false)`;
}

export const E2E_NOTIFICATION_ACTOR_NAME_MARKER = "E2E";
export const E2E_NOTIFICATION_ACTOR_NAME_SQL_PATTERN = `%${E2E_NOTIFICATION_ACTOR_NAME_MARKER}%`;

export type NotificationParticipantIdentity = {
  email?: string | null;
  name?: string | null;
};

export type NotificationActorIdentity = {
  fallbackActorName?: string | null;
  userName?: string | null;
};

export type E2eNotificationIsolationConfig = {
  enabled: boolean;
  viewerEmails: string[];
};

type EnvSource = Readonly<Record<string, string | undefined>>;

function normalizeEmail(email: string | null | undefined) {
  return email?.trim().toLowerCase() ?? "";
}

export function parseE2eNotificationViewerEmails(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const emails: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(/[\s,;]+/)) {
    const normalized = normalizeEmail(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    emails.push(normalized);
  }
  return emails;
}

export function resolveE2eNotificationIsolationConfig(envSource: EnvSource = process.env): E2eNotificationIsolationConfig {
  const enabled = envSource.ORF_E2E_NOTIFICATION_ISOLATION_ENABLED?.trim().toLowerCase() === "true";
  const viewerEmails = parseE2eNotificationViewerEmails(envSource.ORF_E2E_NOTIFICATION_VIEWER_EMAILS);
  return { enabled, viewerEmails };
}

export function isE2eNotificationIsolationEnabled(envSource: EnvSource = process.env): boolean {
  return resolveE2eNotificationIsolationConfig(envSource).enabled;
}

export function normalizedE2eNotificationViewerEmails(envSource: EnvSource = process.env): string[] {
  return resolveE2eNotificationIsolationConfig(envSource).viewerEmails;
}

export function e2eNotificationActorNameSqlPattern(envSource: EnvSource = process.env): string | null {
  return isE2eNotificationIsolationEnabled(envSource) ? E2E_NOTIFICATION_ACTOR_NAME_SQL_PATTERN : null;
}

export function isE2eNotificationActorName(name: string | null | undefined) {
  return (name ?? "").toUpperCase().includes(E2E_NOTIFICATION_ACTOR_NAME_MARKER);
}

export function notificationActorIsolationName(identity: NotificationActorIdentity) {
  return identity.userName?.trim() || identity.fallbackActorName?.trim() || "";
}

export function isE2eNotificationActor(identity: NotificationActorIdentity) {
  return isE2eNotificationActorName(notificationActorIsolationName(identity));
}

export function canReceiveE2eActorNotification(
  participant: NotificationParticipantIdentity,
  viewerEmails: readonly string[] = normalizedE2eNotificationViewerEmails(),
) {
  const email = normalizeEmail(participant.email);
  return (email !== "" && viewerEmails.some((allowed) => normalizeEmail(allowed) === email))
    || isE2eNotificationActorName(participant.name);
}

export function shouldSuppressE2eActorNotificationForRecipient(input: {
  actorName?: string | null;
  enabled?: boolean;
  recipient: NotificationParticipantIdentity;
  viewerEmails?: readonly string[];
}) {
  const enabled = input.enabled ?? isE2eNotificationIsolationEnabled();
  if (!enabled) return false;
  return isE2eNotificationActorName(input.actorName)
    && !canReceiveE2eActorNotification(input.recipient, input.viewerEmails);
}

export function e2eNotificationRecipientVisibilitySql(input: {
  actorNamePatternParam: string;
  actorNameSql: string;
  recipientEmailSql: string;
  recipientNameSql: string;
  viewerEmailsParam: string;
}) {
  return `(
    ${input.actorNamePatternParam}::text IS NULL
    OR ${input.actorNameSql} NOT ILIKE ${input.actorNamePatternParam}::text
    OR lower(coalesce(${input.recipientEmailSql}, '')) = ANY(${input.viewerEmailsParam}::text[])
    OR ${input.recipientNameSql} ILIKE ${input.actorNamePatternParam}::text
  )`;
}

export function visibleSystemNotificationMessageSql(input: {
  actorNamePatternParam: string;
  messageSql: string;
  recipientUserIdParam: string;
  viewerEmailsParam: string;
}) {
  return `NOT EXISTS (
    SELECT 1
    FROM notification_events isolated_event
    LEFT JOIN users isolated_actor ON isolated_actor.id = isolated_event.actor_user_id
    INNER JOIN users isolated_recipient ON isolated_recipient.id = ${input.recipientUserIdParam}::uuid
    WHERE isolated_event.id IN (
      CASE WHEN ${input.messageSql}.source = 'system'
        THEN ${input.messageSql}.system_metadata->>'notificationEventId' END,
      (SELECT isolated_root.system_metadata->>'notificationEventId'
        FROM chat_messages isolated_root
        WHERE isolated_root.id = ${input.messageSql}.root_message_id
          AND isolated_root.source = 'system')
    )
      AND NOT (${notificationResourceVisibleSql("isolated_event", input.recipientUserIdParam)} AND ${e2eNotificationRecipientVisibilitySql({
        actorNamePatternParam: input.actorNamePatternParam,
        actorNameSql: "coalesce(isolated_actor.name, isolated_event.actor_name)",
        recipientEmailSql: "isolated_recipient.email",
        recipientNameSql: "isolated_recipient.name",
        viewerEmailsParam: input.viewerEmailsParam,
      })})
  )`;
}
