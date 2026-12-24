import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getDefaultRuntimeScope, runtimeScopeStorageId } from "../../repositories/runtimeScope";
import {
  ensureOrfChatBotActor,
  ensureOrfChatChannelIntegrationProvider,
  ensureOrfChatChannelMembership,
  ensureOrfChatNamedChannel,
  sendOrfChatMessage,
} from "../orf-chat-delivery";
import {
  syncStateSchema,
  type GitHubDeliveryContext,
  type GitHubOrfChatConfig,
  type OrfChatPostResult,
  type SyncState,
} from "./config";

const githubDeliveryLedgerTableName = "github_orf_chat_deliveries";

let githubDeliveryLedgerReady: Promise<void> | null = null;

async function getDbPool() {
  const { pool } = await import("../../db/client");
  return pool;
}

async function ensureGitHubDeliveryLedger() {
  if (!githubDeliveryLedgerReady) {
    githubDeliveryLedgerReady = (async () => {
      const pool = await getDbPool();
      await pool.query(`
        create table if not exists ${githubDeliveryLedgerTableName} (
          delivery_key text primary key,
          repository text not null,
          event_type text not null,
          subject text not null,
          external_id text not null,
          channel_id text not null references chat_channels(id) on delete cascade,
          source text not null,
          status text not null default 'reserved',
          chat_message_id text references chat_messages(id) on delete set null,
          error text,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          constraint github_orf_chat_deliveries_status_check check (status in ('reserved', 'delivered', 'failed'))
        )
      `);
      await pool.query(`
        create index if not exists github_orf_chat_deliveries_repo_event_idx
          on ${githubDeliveryLedgerTableName} (repository, event_type, subject, created_at desc)
      `);
    })().catch((error) => {
      githubDeliveryLedgerReady = null;
      throw error;
    });
  }

  await githubDeliveryLedgerReady;
}

async function reserveGitHubDelivery(context: GitHubDeliveryContext, channelId: string) {
  await ensureGitHubDeliveryLedger();
  const pool = await getDbPool();
  const result = await pool.query(
    `
      insert into ${githubDeliveryLedgerTableName} (
        delivery_key,
        repository,
        event_type,
        subject,
        external_id,
        channel_id,
        source,
        status,
        updated_at
      )
      values ($1, $2, $3, $4, $5, $6, $7, 'reserved', now())
      on conflict (delivery_key) do update
      set channel_id = excluded.channel_id,
          source = excluded.source,
          status = 'reserved',
          chat_message_id = null,
          error = null,
          updated_at = now()
      where ${githubDeliveryLedgerTableName}.status = 'failed'
         or (
           ${githubDeliveryLedgerTableName}.status = 'reserved'
           and ${githubDeliveryLedgerTableName}.updated_at < now() - interval '10 minutes'
         )
      returning delivery_key
    `,
    [context.deliveryKey, context.repository, context.eventType, context.subject, context.externalId, channelId, context.source],
  );

  return (result.rowCount ?? 0) > 0;
}

async function markGitHubDeliveryDelivered(deliveryKey: string, chatMessageId: string | undefined) {
  const pool = await getDbPool();
  await pool.query(
    `
      update ${githubDeliveryLedgerTableName}
      set status = 'delivered',
          chat_message_id = $2,
          error = null,
          updated_at = now()
      where delivery_key = $1
    `,
    [deliveryKey, chatMessageId ?? null],
  );
}

async function markGitHubDeliveryFailed(deliveryKey: string, error: unknown) {
  const pool = await getDbPool();
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  await pool.query(
    `
      update ${githubDeliveryLedgerTableName}
      set status = 'failed',
          error = $2,
          updated_at = now()
      where delivery_key = $1
    `,
    [deliveryKey, message.slice(0, 1000)],
  );
}

export async function resolveGitHubOrfChatTarget(config: GitHubOrfChatConfig) {
  const scope = await getDefaultRuntimeScope();
  if (!scope) {
    throw new Error("GitHub ORF chat integration requires at least one ORF team");
  }

  const teamId = runtimeScopeStorageId(scope);
  const actor = await ensureOrfChatBotActor({
    botEmail: config.GITHUB_ORF_CHAT_BOT_EMAIL,
    botName: config.GITHUB_ORF_CHAT_BOT_NAME,
    teamId,
  });

  if (config.GITHUB_ORF_CHAT_CHANNEL_ID) {
    await ensureOrfChatChannelIntegrationProvider({
      channelId: config.GITHUB_ORF_CHAT_CHANNEL_ID,
      provider: "github",
      teamId,
    });
    await ensureOrfChatChannelMembership({ channelId: config.GITHUB_ORF_CHAT_CHANNEL_ID, teamId, userId: actor.id });
    return { actor, channelId: config.GITHUB_ORF_CHAT_CHANNEL_ID, teamId };
  }

  const channel = await ensureOrfChatNamedChannel({
    actor,
    displayName: config.GITHUB_ORF_CHAT_CHANNEL_DISPLAY_NAME,
    header: config.GITHUB_ORF_CHAT_CHANNEL_HEADER,
    integrationProvider: "github",
    name: config.GITHUB_ORF_CHAT_CHANNEL_NAME,
    purpose: config.GITHUB_ORF_CHAT_CHANNEL_PURPOSE,
    teamId,
    type: config.GITHUB_ORF_CHAT_CHANNEL_TYPE,
  });
  return { actor, channelId: channel.channelId, teamId };
}

export async function postToOrfChat(
  config: GitHubOrfChatConfig,
  message: string,
  deliveryContext?: GitHubDeliveryContext,
): Promise<OrfChatPostResult> {
  const target = await resolveGitHubOrfChatTarget(config);
  const channelId = target.channelId;

  if (deliveryContext) {
    const reserved = await reserveGitHubDelivery(deliveryContext, channelId);
    if (!reserved) {
      return { posted: false, duplicate: true, channelId };
    }
  }

  try {
    const chatMessageId = await sendOrfChatMessage({
      actor: target.actor,
      body: message,
      channelId,
    });

    if (deliveryContext) {
      await markGitHubDeliveryDelivered(deliveryContext.deliveryKey, chatMessageId);
    }

    return { posted: true, duplicate: false, channelId };
  } catch (error) {
    if (deliveryContext) {
      await markGitHubDeliveryFailed(deliveryContext.deliveryKey, error).catch(() => undefined);
    }
    throw error;
  }
}

export function syncStateKey(config: GitHubOrfChatConfig, branch: string) {
  return `${config.GITHUB_REPOSITORY_FULL_NAME}:${branch}`;
}

export function allBranchesStateKey(config: GitHubOrfChatConfig) {
  return `${config.GITHUB_REPOSITORY_FULL_NAME}:*`;
}

export function openIssuesStateKey(config: GitHubOrfChatConfig) {
  return `${config.GITHUB_REPOSITORY_FULL_NAME}:issues:open`;
}

export async function readSyncState(config: GitHubOrfChatConfig): Promise<SyncState> {
  try {
    const raw = await readFile(config.GITHUB_SYNC_STATE_FILE, "utf8");
    return syncStateSchema.parse(JSON.parse(raw));
  } catch {
    return {};
  }
}

export async function writeSyncState(config: GitHubOrfChatConfig, state: SyncState) {
  await mkdir(dirname(config.GITHUB_SYNC_STATE_FILE), { recursive: true });
  await writeFile(config.GITHUB_SYNC_STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}
