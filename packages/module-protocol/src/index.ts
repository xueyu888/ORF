import type { ComponentType, ReactNode } from "react";

declare const orfUnitOfWorkTokenBrand: unique symbol;

export type OrfUnitOfWorkToken = {
  readonly [orfUnitOfWorkTokenBrand]: true;
};

export type ModuleStorageScope = {
  readonly storageScopeId: string;
};

export type ModuleStopHandler = () => Promise<void> | void;

export interface HttpRouteRegistration<
  TApp = unknown,
  TModuleId extends string = string,
  TMountPath extends string = string,
> {
  readonly moduleId: TModuleId;
  readonly mountPath: TMountPath;
  register(app: TApp): void;
}

export interface HttpRouteRegistry<TApp = unknown> {
  registerRoutes(registration: HttpRouteRegistration<TApp>): void;
}

export interface RuntimeTaskRegistration<
  TModuleId extends string = string,
  TTaskId extends string = string,
> {
  readonly moduleId: TModuleId;
  readonly taskId: TTaskId;
  start(): ModuleStopHandler;
}

export interface RuntimeLifecycleRegistry {
  registerTask(registration: RuntimeTaskRegistration): ModuleStopHandler;
}

export type CommentTargetAccess = "allowed" | "forbidden" | "notFound";
export type CommentTargetInvalidationModel = "feedback" | "workLogs";

export type CommentTargetActor = {
  readonly canManageAllComments?: boolean;
  readonly id: string;
  readonly name: string;
  readonly role: "admin" | "member";
  readonly scope?: ModuleStorageScope | null;
};

export type CommentTargetAttachment = {
  readonly fileName: string;
  readonly id: string;
  readonly mimeType: string;
  readonly previewKind?: string | null;
};

export type CommentTargetSnapshot<TType extends string = string> = {
  readonly readOnly?: boolean;
  readonly storageScopeId: string;
  readonly targetId: string;
  readonly targetType: TType;
  readonly title: string;
};

export type CommentMessageCommittedEvent<TType extends string = string> = {
  readonly actor: CommentTargetActor;
  readonly attachments: readonly CommentTargetAttachment[];
  readonly body: string;
  readonly commentMessageId: string;
  readonly commentThreadId: string;
  readonly createdAt: string;
  readonly mentionedUserIds: readonly string[];
  readonly replyRecipientUserId?: string | null;
  readonly replyToMessageId?: string | null;
  readonly target: CommentTargetSnapshot<TType>;
};

export type CommentTargetCommitResult = {
  readonly feedbackActivityEventId?: string | null;
};

export interface CommentTargetAdapter<
  TType extends string = string,
  TInvalidationModel extends CommentTargetInvalidationModel = CommentTargetInvalidationModel,
> {
  readonly invalidationModel: TInvalidationModel;
  readonly protocolVersion: 1;
  readonly type: TType;
  attachmentMaxBytes?(): Promise<number>;
  canComment(actor: CommentTargetActor, target: CommentTargetSnapshot<TType>): Promise<CommentTargetAccess>;
  canRead(actor: CommentTargetActor, target: CommentTargetSnapshot<TType>): Promise<CommentTargetAccess>;
  href(targetId: string, commentId?: string | null): string;
  lockForComment(unitOfWork: OrfUnitOfWorkToken, target: CommentTargetSnapshot<TType>): Promise<boolean>;
  /** null keeps all active members eligible. An empty list grants no mentions. */
  mentionableUserIds?(actor: CommentTargetActor, target: CommentTargetSnapshot<TType>): Promise<readonly string[] | null>;
  resolve(targetId: string): Promise<CommentTargetSnapshot<TType> | null>;
  afterMessageCommitted?(
    event: CommentMessageCommittedEvent<TType>,
    result?: CommentTargetCommitResult,
  ): Promise<void>;
  onMessageCommitted?(
    event: CommentMessageCommittedEvent<TType>,
    unitOfWork: OrfUnitOfWorkToken,
  ): Promise<CommentTargetCommitResult | void>;
}

export interface CommentTargetRegistration<
  TType extends string = string,
  TModuleId extends string = string,
  TInvalidationModel extends CommentTargetInvalidationModel = CommentTargetInvalidationModel,
> {
  readonly adapter: CommentTargetAdapter<TType, TInvalidationModel>;
  readonly moduleId: TModuleId;
  readonly type: TType;
}

export interface CommentTargetRegistry {
  registerTarget<
    TType extends string = string,
    TModuleId extends string = string,
    TInvalidationModel extends CommentTargetInvalidationModel = CommentTargetInvalidationModel,
  >(registration: CommentTargetRegistration<TType, TModuleId, TInvalidationModel>): void;
}

export interface NotificationPayloadSchema<TPayload = unknown> {
  safeParse(input: unknown): { readonly success: true; readonly data: TPayload } | { readonly success: false };
}

export type NotificationDeliveryClass = "direct" | "mandatory" | "ordinary";
export type NotificationReceiptAttentionLevel = "action_required" | "normal";

export type NotificationReplyTarget<TTargetType extends string = string> = {
  readonly targetId: string;
  readonly targetType: TTargetType;
} | null;

export type NotificationTarget<TTargetType extends string = string> = {
  readonly href: string;
  readonly id: string;
  readonly type: TTargetType;
};

export interface NotificationPolicyDescriptor<
  TKind extends string = string,
  TStream extends string = string,
> {
  readonly kind: TKind;
  readonly replyTarget: "notification-target" | "metadata-comment-target" | "none";
  readonly stream: TStream;
}

export type NotificationAction = {
  readonly href: string;
  readonly label: string;
} | null;

export interface NotificationPresentationActionInput<
  TKind extends string = string,
  TTargetType extends string = string,
> {
  readonly body: string;
  readonly kind: TKind;
  readonly metadata?: Record<string, string> | null;
  readonly targetHref: string;
  readonly targetType: TTargetType;
  readonly title: string;
}

export type NotificationPresentationRecipient = {
  readonly attentionLevel: NotificationReceiptAttentionLevel;
  readonly deliveryClass: NotificationDeliveryClass;
  readonly reasons: readonly string[];
  readonly userId: string;
};

export type NotificationPresentation<
  TKind extends string = string,
  TTargetType extends string = string,
  TReplyTargetType extends string = string,
  TStream extends string = string,
> = {
  readonly actorName: string;
  readonly actorUserId?: string | null;
  readonly action: NotificationAction;
  readonly body: string;
  readonly kind: TKind;
  readonly metadata: Record<string, string>;
  readonly recipient: NotificationPresentationRecipient;
  readonly replyTarget: NotificationReplyTarget<TReplyTargetType>;
  readonly stream: TStream;
  readonly target: NotificationTarget<TTargetType>;
  readonly title: string;
};

export interface NotificationPresentationProvider<
  TPayload = unknown,
  TKind extends string = string,
  TTargetType extends string = string,
  TReplyTargetType extends string = string,
  TStream extends string = string,
> {
  readonly namespace: string;
  readonly kinds: readonly TKind[];
  readonly payloadSchema: NotificationPayloadSchema<TPayload>;
  policy(kind: TKind): NotificationPolicyDescriptor<TKind, TStream>;
  action(input: NotificationPresentationActionInput<TKind, TTargetType>): NotificationAction;
  present(
    payload: TPayload,
    recipient: NotificationPresentationRecipient,
  ): NotificationPresentation<TKind, TTargetType, TReplyTargetType, TStream>;
}

export interface NotificationPresentationRegistry {
  registerProvider<
    TPayload = unknown,
    TKind extends string = string,
    TTargetType extends string = string,
    TReplyTargetType extends string = string,
    TStream extends string = string,
  >(provider: NotificationPresentationProvider<TPayload, TKind, TTargetType, TReplyTargetType, TStream>): void;
}

export interface ReferenceProvider<TDatabase = unknown> {
  readonly protocolVersion: 1;
  findTeamId(database: TDatabase, entityId: string): Promise<string | null>;
  hasProjectReference(
    database: TDatabase,
    input: { readonly projectId: string; readonly storageScopeId: string },
  ): Promise<boolean>;
  hasUserReference(
    database: TDatabase,
    input: { readonly storageScopeId: string; readonly userId: string },
  ): Promise<boolean>;
}

export interface ReferenceProviderRegistry<TDatabase = unknown> {
  registerProvider(provider: ReferenceProvider<TDatabase>): void;
}

export interface DriveContextReference {
  readonly id: string;
  readonly title: string;
}

export interface DriveContextProvider<TType extends string = string> {
  readonly protocolVersion: 1;
  readonly type: TType;
  getReferences(input: {
    readonly contextIds: readonly string[];
    readonly storageScopeId: string;
  }): Promise<readonly DriveContextReference[]>;
  searchReferences(input: {
    readonly contextIds?: readonly string[];
    readonly limit?: number;
    readonly query: string;
    readonly storageScopeId: string;
  }): Promise<readonly DriveContextReference[]>;
}

export interface DriveContextRegistry<TType extends string = string> {
  registerProvider(provider: DriveContextProvider<TType>): void;
}

export interface ModuleSchemaGuard<TDatabase = unknown> {
  readonly moduleId: string;
  readonly protocolVersion: 1;
  ensureReady(database: TDatabase): Promise<void>;
}

export interface ModuleSchemaGuardRegistry<TDatabase = unknown> {
  registerGuard(guard: ModuleSchemaGuard<TDatabase>): void;
}

export interface ServerModuleRegistry<TApp = unknown, TDatabase = unknown> {
  readonly protocolVersion: 1;
  readonly commentTargets: CommentTargetRegistry;
  readonly driveContexts: DriveContextRegistry;
  readonly http: HttpRouteRegistry<TApp>;
  readonly lifecycle: RuntimeLifecycleRegistry;
  readonly notificationKinds: NotificationPresentationRegistry;
  readonly references: ReferenceProviderRegistry<TDatabase>;
  readonly schemaGuards?: ModuleSchemaGuardRegistry<TDatabase>;
}

export interface ServerModuleHealth<TModuleId extends string = string> {
  readonly id: TModuleId;
  readonly ok: boolean;
  readonly stopped: boolean;
}

export interface ServerModuleHandle<TModuleId extends string = string, TQueries = unknown> {
  readonly id: TModuleId;
  readonly queries: TQueries;
  health(): Promise<ServerModuleHealth<TModuleId>>;
  stop(): Promise<void>;
}

export type OrfWebModuleCommandItem = {
  readonly content?: ReactNode;
  readonly serverMatch?: boolean;
  readonly label: string;
  readonly path: string;
  readonly searchText: string;
  readonly type: string;
};

export type OrfWebModuleCommandSearchContext<CurrentUser = unknown> = {
  readonly currentUser: CurrentUser | null;
};

export type OrfWebModuleCommandSearchOptions = {
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type OrfWebModuleCommandSearch<CurrentUser = unknown> = {
  readonly minQueryLength?: number;
  readonly canSearch?: (context: OrfWebModuleCommandSearchContext<CurrentUser>) => boolean;
  search(query: string, options: OrfWebModuleCommandSearchOptions): Promise<readonly OrfWebModuleCommandItem[]>;
};

export type OrfWebModuleRouteDefinition = {
  readonly id: string;
  readonly path: string;
  readonly routePath: string;
  readonly title: string;
};

export type OrfWebModuleRoute = OrfWebModuleRouteDefinition & {
  readonly Page: ComponentType;
};

export type OrfWebModuleNavigation = {
  readonly label: string;
  readonly path: string;
};

export type OrfWebModuleContribution<CurrentUser = unknown> = {
  readonly actions?: Readonly<Record<string, string>>;
  readonly breadcrumb: (pathname: string) => string | null;
  readonly commands?: readonly OrfWebModuleCommandSearch<CurrentUser>[];
  readonly id: string;
  readonly navigation: OrfWebModuleNavigation;
  readonly preload?: () => Promise<unknown>;
  readonly routes: readonly OrfWebModuleRoute[];
};
