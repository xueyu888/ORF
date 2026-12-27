import type { PageVisualBackgroundScene, VisualBackgroundScene } from "../domain/settings/visualBackgrounds";
import { webModulePageBackgroundScene } from "./webModuleRegistry";

export type VisualSkinSlotKind = "login" | "chrome" | "page";
export type VisualSkinPreviewShape = "login" | "topbar" | "sidebar" | "page";

export type VisualSkinSlotDescriptor = {
  scene: VisualBackgroundScene;
  label: string;
  group: string;
  kind: VisualSkinSlotKind;
  previewShape: VisualSkinPreviewShape;
};

export const visualSkinSlots = [
  { scene: "login_background", label: "登录页", group: "入口", kind: "login", previewShape: "login" },
  { scene: "topbar_background", label: "顶部栏（移动端）", group: "外壳", kind: "chrome", previewShape: "topbar" },
  { scene: "sidebar_background", label: "外壳与侧栏", group: "外壳", kind: "chrome", previewShape: "sidebar" },
  { scene: "page_work_logs_background", label: "工作日志", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_reports_background", label: "积分统计", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_chat_background", label: "聊天", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_resources_background", label: "资源", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_settings_background", label: "个人设置", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_feedback_background", label: "问题与项目", group: "页面", kind: "page", previewShape: "page" },
  { scene: "page_system_background", label: "系统管理", group: "页面", kind: "page", previewShape: "page" },
] as const satisfies readonly VisualSkinSlotDescriptor[];

export const defaultVisualSkinScene = "sidebar_background" satisfies VisualBackgroundScene;
export const visualSkinPageSlots = visualSkinSlots.filter((slot) => slot.kind === "page");

export function visualSkinSlotByScene(scene: VisualBackgroundScene) {
  return visualSkinSlots.find((slot) => slot.scene === scene) ?? visualSkinSlots[0];
}

export function pageVisualBackgroundSceneForPath(pathname: string): PageVisualBackgroundScene | null {
  if (pathname.startsWith("/projects")) return "page_feedback_background";
  if (pathname.startsWith("/chat")) return "page_chat_background";
  if (pathname.startsWith("/work-logs")) return "page_work_logs_background";
  if (pathname === "/points" || pathname === "/points/") return "page_reports_background";
  if (pathname.startsWith("/resources")) return "page_resources_background";
  if (pathname === "/settings" || pathname.startsWith("/settings/")) return "page_settings_background";
  const webModuleScene = webModulePageBackgroundScene(pathname);
  if (webModuleScene) return webModuleScene;
  if (pathname.startsWith("/system")) return "page_system_background";
  return null;
}

export function effectiveBackgroundScene(
  scene: VisualBackgroundScene | null,
  wallpaperEnabled: boolean,
  mobileWeb: boolean,
) {
  if (!wallpaperEnabled || (mobileWeb ? scene === "sidebar_background" : scene === "topbar_background")) return null;
  return scene;
}
