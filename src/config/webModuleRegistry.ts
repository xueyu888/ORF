import type { LucideIcon } from "lucide-react";
import type {
  OrfWebModuleCommandItem,
  OrfWebModuleContribution,
} from "@orf/module-protocol";
import type { PageVisualBackgroundScene } from "../domain/settings/visualBackgrounds";
import type { AnyChatReferenceCardRegistration } from "../features/chat/chatReferenceCardProvider";
import type { OrfUser } from "../types/orf";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";

type RegisteredWebModuleUser = Pick<OrfUser, "role" | "status" | "authLinked">;
type RegisteredWebModule = OrfWebModuleContribution<RegisteredWebModuleUser> & {
  readonly canCreate?: (user: RegisteredWebModuleUser | null) => boolean;
  readonly chatReferenceCards?: readonly AnyChatReferenceCardRegistration[];
  readonly matchesPath?: (pathname: string) => boolean;
  readonly navigationIcon?: LucideIcon;
  readonly pageBackgroundScene?: PageVisualBackgroundScene;
};
export type RegisteredWebModuleCommandItem = OrfWebModuleCommandItem;

const feedbackWebModule = feedbackWebContribution satisfies RegisteredWebModule;

export const registeredWebModules = [
  feedbackWebModule,
] as const satisfies readonly RegisteredWebModule[];

export const registeredWebModuleRoutes = registeredWebModules.flatMap((module) => module.routes);

export const registeredWebModuleCommandSearches = registeredWebModules.flatMap((module) =>
  module.commands ?? [],
);

export const registeredWebModulePreloads = registeredWebModules.flatMap((module) =>
  module.preload ? [module.preload] : [],
);

export const registeredWebModuleChatReferenceCards = registeredWebModules.flatMap((module) =>
  module.chatReferenceCards ?? [],
);

export function webModuleBreadcrumb(pathname: string) {
  for (const module of registeredWebModules) {
    const label = module.breadcrumb(pathname);
    if (label) return label;
  }
  return null;
}

export function webModuleById(moduleId: string): RegisteredWebModule | null {
  return registeredWebModules.find((module) => module.id === moduleId) ?? null;
}

export function requiredWebModuleAction(moduleId: string, action: string) {
  const module = webModuleById(moduleId);
  const path = module?.actions?.[action]?.trim();
  if (!path) {
    throw new Error(`Web module ${moduleId} must define action ${action}`);
  }
  return path;
}

function moduleMatchesPathname(module: RegisteredWebModule, pathname: string) {
  if (module.matchesPath) return module.matchesPath(pathname);
  const basePath = module.navigation.path;
  return pathname === basePath || pathname.startsWith(`${basePath}/`) || module.breadcrumb(pathname) !== null;
}

export function webModuleMatchesPath(moduleId: string, pathname: string) {
  const module = webModuleById(moduleId);
  return module ? moduleMatchesPathname(module, pathname) : false;
}

export function webModuleForPath(pathname: string): RegisteredWebModule | null {
  return registeredWebModules.find((module) => moduleMatchesPathname(module, pathname)) ?? null;
}

export function webModulePageBackgroundScene(pathname: string): PageVisualBackgroundScene | null {
  return webModuleForPath(pathname)?.pageBackgroundScene ?? null;
}

export function webModulePreloadForPath(pathname: string): Promise<unknown> | null {
  const preload = webModuleForPath(pathname)?.preload;
  return preload ? preload() : null;
}

export function webModuleCanCreate(moduleId: string, user: RegisteredWebModuleUser | null) {
  const module = webModuleById(moduleId);
  return module?.canCreate ? module.canCreate(user) : false;
}
