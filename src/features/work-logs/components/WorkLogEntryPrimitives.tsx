import { MessageCircle } from "lucide-react";
import { Button } from "../../../components/ui";
import { OrfRichTextMarkdownViewer } from "../../rich-text/OrfRichTextMarkdownViewer";

export function WorkLogCommentButton({
  count,
  label,
  onClick,
}: {
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="work-logs-comment-button"
      aria-label={label}
      onClick={onClick}
    >
      <MessageCircle className="h-4 w-4" />
      {count > 0 ? `评论 ${count}` : "评论"}
    </Button>
  );
}

export function WorkLogMarkdown({ body }: { body: string }) {
  return (
    <div className="work-logs-activity-markdown">
      <OrfRichTextMarkdownViewer
        body={body}
        compact
      />
    </div>
  );
}
