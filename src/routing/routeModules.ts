import { lazy, type ComponentType } from "react";
import { registeredWebModulePreloads, webModulePreloadForPath } from "../config/webModuleRegistry";

type PageModule<TExport extends string, TComponent extends ComponentType> = Record<TExport, TComponent>;

function createRouteModule<TExport extends string, TComponent extends ComponentType>(
  loader: () => Promise<PageModule<TExport, TComponent>>,
  exportName: TExport,
) {
  let request: Promise<PageModule<TExport, TComponent>> | null = null;
  const preload = () => {
    request ??= loader();
    return request;
  };
  return {
    Component: lazy(async () => ({ default: (await preload())[exportName] })),
    preload,
  };
}

const auth = createRouteModule(() => import("../pages/AuthPage"), "AuthPage");
const chat = createRouteModule(() => import("../pages/ChatPage"), "ChatPage");
const drive = createRouteModule(() => import("../pages/DrivePage"), "DrivePage");
const members = createRouteModule(() => import("../pages/MembersPage"), "MembersPage");
const permissions = createRouteModule(() => import("../pages/PermissionsPage"), "PermissionsPage");
const personalSettings = createRouteModule(() => import("../pages/PersonalSettingsPage"), "PersonalSettingsPage");
const archive = createRouteModule(() => import("../pages/LegacyArchivePage"), "LegacyArchivePage");
const system = createRouteModule(() => import("../pages/SystemManagementPage"), "SystemManagementPage");
const systemSettings = createRouteModule(() => import("../pages/SettingsPage"), "SystemSettingsPage");
const workLogs = createRouteModule(() => import("../pages/WorkLogsPage"), "WorkLogsPage");
const points = createRouteModule(() => import("../pages/PointsPage"), "PointsPage");

export const AuthPage = auth.Component;
export const ChatPage = chat.Component;
export const DrivePage = drive.Component;
export const MembersPage = members.Component;
export const PermissionsPage = permissions.Component;
export const PersonalSettingsPage = personalSettings.Component;
export const LegacyArchivePage = archive.Component;
export const SystemManagementPage = system.Component;
export const SystemSettingsPage = systemSettings.Component;
export const WorkLogsPage = workLogs.Component;
export const PointsPage = points.Component;

export function preloadRouteModule(pathname: string): Promise<unknown> {
  const cleanPath = pathname.split(/[?#]/, 1)[0]?.replace(/\/+$/, "") || "/";

  if (cleanPath === "/auth" || cleanPath.startsWith("/auth/")) return auth.preload();
  if (cleanPath === "/work-logs" || cleanPath.startsWith("/work-logs/")) return workLogs.preload();
  if (cleanPath === "/points") return points.preload();
  if (cleanPath === "/chat" || cleanPath.startsWith("/chat/")) return chat.preload();
  if (cleanPath === "/resources" || cleanPath.startsWith("/resources/") || cleanPath === "/drive" || cleanPath.startsWith("/drive/")) {
    return drive.preload();
  }
  if (cleanPath === "/settings/system" || cleanPath === "/system/settings" || cleanPath.startsWith("/system/settings/")) {
    return Promise.allSettled([system.preload(), systemSettings.preload()]);
  }
  if (cleanPath === "/settings" || cleanPath.startsWith("/settings/")) return personalSettings.preload();
  if (cleanPath === "/system/members" || cleanPath.startsWith("/system/members/") || cleanPath === "/members") {
    return Promise.allSettled([system.preload(), members.preload()]);
  }
  if (cleanPath === "/system/permissions" || cleanPath.startsWith("/system/permissions/") || cleanPath === "/permissions") {
    return Promise.allSettled([system.preload(), permissions.preload()]);
  }
  if (cleanPath === "/system" || cleanPath.startsWith("/system/")) {
    return Promise.allSettled([system.preload(), members.preload()]);
  }

  const modulePreload = webModulePreloadForPath(cleanPath);
  if (modulePreload) return modulePreload;

  return Promise.resolve();
}

export function preloadProductionRouteModules() {
  return Promise.allSettled([
    workLogs.preload(),
    points.preload(),
    chat.preload(),
    drive.preload(),
    personalSettings.preload(),
    system.preload(),
    members.preload(),
    permissions.preload(),
    systemSettings.preload(),
    ...registeredWebModulePreloads.map((preload) => preload()),
  ]);
}
