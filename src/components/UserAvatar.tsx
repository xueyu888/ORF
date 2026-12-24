import { clsx } from "clsx";
import type { HTMLAttributes } from "react";
import { useEffect, useState } from "react";
import { avatarStyleForName } from "../utils/avatar";
import { initials } from "../utils/format";

const sizeClasses = {
  sm: "orf-user-avatar-sm",
  md: "orf-user-avatar-md",
  lg: "orf-user-avatar-lg",
  xl: "orf-user-avatar-xl",
};

export function UserAvatar({
  avatarUrl,
  className,
  frame = true,
  name,
  size = "md",
  title,
  ...props
}: {
  avatarUrl?: string | null;
  className?: string;
  frame?: boolean;
  name: string;
  size?: keyof typeof sizeClasses;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  const [imageFailed, setImageFailed] = useState(false);
  const showImage = Boolean(avatarUrl && !imageFailed);

  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);

  return (
    <div
      {...props}
      className={clsx(
        "orf-user-avatar",
        frame && "orf-user-avatar-framed",
        sizeClasses[size],
        className,
      )}
      style={showImage ? undefined : avatarStyleForName(name)}
      title={title ?? name}
    >
      {showImage ? (
        <img
          className="orf-user-avatar-image"
          src={avatarUrl ?? undefined}
          alt=""
          draggable={false}
          onError={() => setImageFailed(true)}
        />
      ) : (
        initials(name)
      )}
    </div>
  );
}
