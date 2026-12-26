import {
  Keyboard,
  BellRing,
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

export type NavigationPageItem = {
  readonly chord?: string;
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
  | "showShortcuts"
  | "createIssue"
  | "createIssueFromTemplate"
  | "logout";

export type QuickActionItem = {
  readonly shortcut?: string;
  readonly action: QuickActionId;
  readonly description: string;
  readonly icon: LucideIcon;
  readonly keywords: readonly string[];
  readonly label: string;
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

export const navItems: readonly NavigationPageItem[] = [
  { label: "收件箱", path: "/inbox", chord: "i", icon: Inbox, keywords: ["通知", "未读", "inbox"] },
  { label: "我的工作", path: "/my-issues", chord: "m", icon: CircleDot, keywords: ["我负责的", "待我验证", "我的问题"] },
  { label: "待分诊", path: "/triage", chord: "t", icon: ScanLine, keywords: ["采纳", "分诊", "triage"] },
  { label: "全部问题", path: "/issues", chord: "a", icon: Layers, keywords: ["反馈", "issue", "问题"] },
  { label: "已保存视图", path: "/issues?saved=1", icon: Bookmark },
  { label: "全部项目", path: "/projects", chord: "p", icon: FolderKanban, keywords: ["项目", "projects"] },
  {
    label: "工作日志",
    path: "/work-logs", chord: "w",
    icon: NotebookPen,
    description: "记录与回顾每日工作进展",
    keywords: ["日志", "日报", "工作记录", "work-logs", "log"],
  },
  {
    label: "积分统计",
    path: "/points", chord: "r",
    icon: Trophy,
    description: "月度积分排行榜、Issue 核分与专项积分统计",
    keywords: ["积分", "排行", "排行榜", "统计", "月度", "薪资", "points", "reports", "leaderboard"],
  },
  {
    label: "聊天",
    path: "/chat", chord: "c",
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
  ...webModuleNavigationItems(),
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
    action: "showShortcuts", shortcut: "?",
    description: "查看全局导航与问题操作快捷键",
    icon: Keyboard, keywords: ["快捷键", "帮助", "shortcuts", "?"], label: "查看全部快捷键",
  },
  {
    action: "createIssue", shortcut: "c",
    description: "提交给团队或记给自己",
    icon: Plus,
    keywords: ["新建问题", "创建问题", "issue", "create"],
    label: "新建问题",
  },
  {
    action: "createIssueFromTemplate",
    description: "选择团队模板，填入问题草稿",
    icon: Plus,
    keywords: ["模板", "问题", "template"],
    label: "从模板新建问题",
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

export function navigationChord(key: string | null, started: number | null, now: number) {
  if (!key || started === null || now - started > 800) return;
  return navItems.find(page => page.chord === key);
}
