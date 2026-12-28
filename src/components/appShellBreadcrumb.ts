import { isLegacyArchiveLink } from "@orf/contracts/types/orf";
import { registeredWebModules, webModuleBreadcrumb } from "../config/webModuleRegistry";

const projectIssues = { value: "issues", label: "问题" } as const;
export const projectTabs = [
  { value: "overview", label: "概览" },
  projectIssues,
  { value: "milestones", label: "里程碑" },
  { value: "activity", label: "进展" },
  { value: "resources", label: "资源" },
] as const;

export function projectTab(params: URLSearchParams) {
  return projectTabs.find(tab => tab.value === params.get("tab")) ?? projectIssues;
}

function webModuleTitleMap() {
  return Object.fromEntries(registeredWebModules.flatMap((module) => {
    const segment = module.navigation.path.split("/").filter(Boolean)[0];
    return segment ? [[segment, module.navigation.label]] : [];
  }));
}

const titleMap: Record<string, string> = {
  dashboard: "ORF 仪表盘",
  "work-logs": "工作日志",
  points: "积分统计",
  drive: "资源",
  resources: "资源",
  chat: "聊天",
  ...webModuleTitleMap(),
  notifications: "聊天",
  "strategy-map": "策略地图",
  "ai-evaluation": "AI 评估",
  system: "系统管理",
  members: "成员管理",
  permissions: "权限管理",
  settings: "系统设置",
};

export function breadcrumb(pathname: string) {
  const moduleBreadcrumb = webModuleBreadcrumb(pathname);
  if (moduleBreadcrumb) {
    return moduleBreadcrumb;
  }

  if (isLegacyArchiveLink(pathname)) return "历史归档";
  if (/^\/projects\/?$/.test(pathname)) return "全部项目";
  if (pathname.startsWith("/projects/")) return "项目";

  if (/^\/chat(?:\/.*)?\/?$/.test(pathname)) {
    return "聊天";
  }

  if (/^\/resources\/[^/]+\/preview\/?$/.test(pathname)) {
    return "资源 / 预览";
  }

  if (/^\/resources\/[^/]+\/?$/.test(pathname)) {
    return "资源 / 详情";
  }

  if (/^\/settings\/?$/.test(pathname)) {
    return "个人设置";
  }

  if (/^\/settings\/system\/?$/.test(pathname)) {
    return "系统管理 / 系统设置";
  }

  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0) {
    return "仪表盘";
  }

  return parts.map((part) => titleMap[part] ?? part).join(" / ");
}
