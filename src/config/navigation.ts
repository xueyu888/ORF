import {
  BarChart3,
  BellRing,
  CheckSquare,
  Plus,
  FolderKanban,
  Layers,
  CircleDot,
  ScanLine,
  Bookmark,
  HardDrive,
  Inbox,
  LogOut,
  MessagesSquare,
  NotebookPen,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  SunMoon,
  Trophy,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import type { FrontendVisibilityKey } from "./frontendVisibility";
import { registeredWebModules } from "./webModuleRegistry";
import type { PermissionKey } from "./permissions";

export type NavigationPageItem = {
  readonly description?: string;
  readonly icon: LucideIcon;
  readonly keywords?: readonly string[];
  readonly label: string;
  readonly path: string;
  readonly visibilityKey?: FrontendVisibilityKey;
};

export type QuickActionId =
  | "toggleAppearance"
  | "openAttention"
  | "createIssue"
  | "logout";

export type QuickActionItem = {
  readonly action: QuickActionId;
  readonly description: string;
  readonly icon: LucideIcon;
  readonly keywords: readonly string[];
  readonly label: string;
  readonly permission?: PermissionKey;
  readonly tone?: "default" | "danger";
};

const webModuleNavigationMeta: Record<string, { description: string; keywords: readonly string[] }> = {
  feedback: {
    description: "查看、提交与跟踪团队反馈",
    keywords: ["反馈", "问题", "工单", "建议", "feedback", "issue"],
  },
};

function webModuleNavigationItems(): NavigationPageItem[] {
  return registeredWebModules.map((module) => ({
    description: webModuleNavigationMeta[module.id]?.description,
    icon: module.navigationIcon ?? Inbox,
    keywords: webModuleNavigationMeta[module.id]?.keywords,
    label: module.navigation.label,
    path: module.navigation.path,
  }));
}

const legacyPages: readonly NavigationPageItem[] = [
  {
    label: "悬赏大厅",
    path: "/bounties",
    icon: Trophy,
    description: "浏览公开悬赏与可参与目标",
    keywords: ["悬赏", "大厅", "广场", "目标", "bounties"],
  },
  {
    label: "我的挑战",
    path: "/tasks",
    icon: CheckSquare,
    description: "管理我的目标、指标与行动项",
    keywords: ["挑战", "目标", "指标", "行动项", "任务", "tasks", "okr"],
  },
  ...webModuleNavigationItems(),
  {
    label: "统计",
    path: "/reports",
    icon: BarChart3,
    description: "查看团队产出与统计报表",
    keywords: ["统计", "报表", "排行榜", "数据", "reports"],
  },
];

export const navItems: readonly NavigationPageItem[] = [
  { label: "收件箱", path: "/inbox", icon: Inbox, keywords: ["通知", "未读", "inbox"] },
  { label: "我的工作", path: "/my-issues", icon: CircleDot, keywords: ["我负责的", "待我验证", "我的问题"] },
  { label: "待分诊", path: "/triage", icon: ScanLine, keywords: ["采纳", "分诊", "triage"] },
  { label: "全部问题", path: "/issues", icon: Layers, keywords: ["反馈", "issue", "问题"] },
  { label: "已保存视图", path: "/issues?saved=1", icon: Bookmark },
  { label: "全部项目", path: "/projects", icon: FolderKanban, keywords: ["项目", "projects"] },
  {
    label: "工作日志",
    path: "/work-logs",
    icon: NotebookPen,
    description: "记录与回顾每日工作进展",
    keywords: ["日志", "日报", "工作记录", "work-logs", "log"],
  },
  {
    label: "聊天",
    path: "/chat",
    icon: MessagesSquare,
    description: "团队频道、私聊与系统通知",
    keywords: ["聊天", "消息", "频道", "沟通", "私聊", "chat"],
  },
  {
    label: "资源",
    path: "/resources",
    icon: HardDrive,
    description: "团队资源与云盘文件",
    keywords: ["团队资源", "云盘", "网盘", "文件", "资料", "drive", "resources"],
  },
  {
    label: "系统管理",
    path: "/system",
    icon: Settings,
    description: "成员、权限与系统全局管理",
    keywords: ["系统", "管理", "后台", "system", "admin"],
  },
];

export const personalNavigationPages: readonly NavigationPageItem[] = [
  {
    label: "个人设置",
    path: "/settings",
    icon: SlidersHorizontal,
    description: "外观主题、显示偏好与账号资料",
    keywords: ["个人设置", "设置", "偏好", "外观", "皮肤", "主题", "头像", "密码", "settings"],
    visibilityKey: "nav.personalSettings",
  },
];

export const systemManagementPages: readonly NavigationPageItem[] = [
  {
    label: "成员管理",
    path: "/system/members",
    icon: UsersRound,
    description: "管理成员账号与加入审核",
    keywords: ["成员", "用户", "账号", "审批", "members"],
  },
  {
    label: "权限管理",
    path: "/system/permissions",
    icon: ShieldCheck,
    description: "配置角色权限与访问规则",
    keywords: ["权限", "角色", "规则", "permissions"],
  },
  {
    label: "系统设置",
    path: "/system/settings",
    icon: Settings,
    description: "全局系统参数与集成配置",
    keywords: ["系统设置", "集成", "配置", "system settings"],
  },
];

const workspaceNavItems = navItems.filter((item) => item.path !== "/system");
const systemRootNavItems = navItems.filter((item) => item.path === "/system");

export const quickPages: readonly NavigationPageItem[] = [
  ...workspaceNavItems,
  ...legacyPages,
  ...personalNavigationPages,
  ...systemRootNavItems,
  ...systemManagementPages,
];

export const quickActions: readonly QuickActionItem[] = [
  {
    action: "toggleAppearance",
    description: "在亮色与暗色外观之间快速切换",
    icon: SunMoon,
    keywords: ["切换亮/暗外观", "亮色", "暗色", "深色", "浅色", "外观", "主题", "夜间", "theme", "dark", "light", "appearance"],
    label: "切换亮/暗外观",
  },
  {
    action: "openAttention",
    description: "打开待我处理提醒与系统通知",
    icon: BellRing,
    keywords: ["待我处理", "提醒", "通知", "未读", "消息", "attention", "inbox", "notifications"],
    label: "打开待我处理",
  },
  {
    action: "createIssue",
    description: "提交给团队或记给自己",
    icon: Plus,
    keywords: ["新建问题", "创建问题", "issue", "create"],
    label: "新建问题",
  },
  {
    action: "logout",
    description: "退出当前账号并返回登录页",
    icon: LogOut,
    keywords: ["退出登录", "登出", "注销", "切换账号", "logout", "signout"],
    label: "退出登录",
    tone: "danger",
  },
];

export const quickCommands = [
  ...quickPages.map((item) => ({ ...item, kind: "page" as const })),
  ...quickActions.map((item) => ({ ...item, kind: "action" as const })),
];
