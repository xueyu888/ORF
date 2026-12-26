import type { ReactNode } from "react";

const badgeClasses = {
  gold: "bounty-badge-gold",
  warning: "bounty-badge-warning",
  success: "bounty-badge-success",
};

export function BountyBadge({ children, tone }: { children: ReactNode; tone: keyof typeof badgeClasses }) {
  return <span className={`bounty-badge ${badgeClasses[tone]}`}>{children}</span>;
}
