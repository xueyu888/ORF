import { ApiError } from "./apiClient";

export function userMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "登录已过期，请重新登录";
    }

    if (error.status === 403) {
      return "只有管理员可以操作成员";
    }

    if (error.status === 409) {
      if (error.message === "Admin cannot delete self") {
        return "管理员不能删除自己";
      }

      if (error.message === "Admin cannot demote self") {
        return "管理员不能将自己降级为成员";
      }

      if (error.message === "Name already exists") {
        return "已存在同名成员";
      }

      if (error.message === "User already exists") {
        return "已存在同邮箱成员，请直接编辑已有成员";
      }

      if (error.message === "User is not disabled") {
        return "该用户当前不是停用状态";
      }

      if (error.message === "User is referenced by ORF records") {
        return "该成员已被 ORF 业务记录引用，不能删除，请改为停用";
      }

      if (error.message === "User login identity is not linked") {
        return "该成员还没有绑定登录身份，不能重置密码";
      }

      return error.message;
    }

    if (error.status === 400 && error.message === "Password must be at least 8 characters") {
      return "密码至少 8 位";
    }

    if (error.status === 404) {
      if (error.message === "Ory identity not found") {
        return "登录身份不存在，请先重新绑定账号";
      }

      return "用户不存在，已刷新成员列表";
    }

    if (error.status === 503 && error.message === "Ory admin URL is not configured") {
      return "修改或删除已绑定登录账号需要先配置 Ory 管理接口";
    }

    return error.message || fallback;
  }

  return fallback;
}

export function avatarMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "登录已过期，请重新登录";
    }

    if (error.status === 413) {
      return "头像图片过大，请压缩后再上传";
    }

    if (error.status === 415) {
      return "头像只支持 PNG、JPEG、GIF 或 WebP 图片";
    }

    if (error.status === 400) {
      return "头像图片文件无效";
    }

    if (error.status === 404) {
      return "当前用户不存在，请重新登录";
    }

    return error.message || fallback;
  }

  return fallback;
}

export function businessMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "登录已过期，请重新登录";
    }

    if (error.status === 403) {
      return "没有执行这个操作的权限";
    }

    if (error.status === 404) {
      return "操作对象不存在，已刷新数据";
    }

    if (error.status === 409) {
      return error.message || "数据状态已变化，请刷新后再试";
    }

    return error.message || fallback;
  }

  return fallback;
}
