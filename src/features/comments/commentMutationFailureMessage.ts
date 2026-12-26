import { ApiError } from "../../state/api/httpClient";

export function commentMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    const isAttachmentMutation = fallback.includes("图片") || fallback.includes("附件");

    if (error.status === 401) {
      return "登录已过期，请重新登录";
    }

    if (error.status === 403) {
      return isAttachmentMutation ? "没有权限上传这个评论附件" : "只能编辑或删除自己的评论";
    }

    if (error.status === 404) {
      return "评论对象不存在";
    }

    if (error.status === 413) {
      return "附件大小超过系统配置上限";
    }

    if (error.status === 415) {
      return "不支持这种附件类型";
    }

    if (error.status === 400) {
      return isAttachmentMutation ? "附件文件无效" : "评论内容不能为空";
    }

    return error.message || fallback;
  }

  return fallback;
}
