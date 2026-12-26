import { useEffect, useState } from "react";
import { SelectMenu } from "../../../components/SelectMenu";
import { Button } from "../../../components/ui";
import { getFeedbackReferences, type FeedbackReferenceSummary } from "../../../feedback/feedbackWebClient";
import { getLegacyDriveContextOptions } from "../../../state/api/driveApi";
import { useDirectory } from "../../../state/OrfProvider";
import type { LegacyDriveContextOption } from "../../../types/orf";
import { contextTypeLabel, type DriveContextOption } from "./driveBrowserTypes";

type LegacyOptions = { status: "idle" | "loading" | "failed" } | { status: "ready"; options: LegacyDriveContextOption[] };

export function DriveContextPicker({ onSelect }: { onSelect: (option: DriveContextOption) => void }) {
  const { projects } = useDirectory();
  const [query, setQuery] = useState("");
  const [feedback, setFeedback] = useState<FeedbackReferenceSummary[] | null>([]);
  const [legacy, setLegacy] = useState<LegacyOptions>({ status: "idle" });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      // Exact IDs are returned first, even when many newer reports match the same search.
      void getFeedbackReferences({ ids: query ? [query] : [], query, signal })
        .then((items) => { if (!signal.aborted) setFeedback(items); })
        .catch(() => { if (!signal.aborted) setFeedback(null); });
    }, query ? 200 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  useEffect(() => {
    if (legacy.status !== "loading") return;
    const controller = new AbortController();
    void getLegacyDriveContextOptions(controller.signal)
      .then((options) => { if (!controller.signal.aborted) setLegacy({ status: "ready", options }); })
      .catch(() => { if (!controller.signal.aborted) setLegacy({ status: "failed" }); });
    return () => controller.abort();
  }, [legacy.status]);

  const items: DriveContextOption[] = [
    ...projects.map(({ id, name }) => ({ id, title: name, type: "project" as const })),
    ...(feedback ?? []).map((item) => ({ ...item, type: "feedback" as const })),
    ...(legacy.status === "ready" ? legacy.options : []),
  ];
  const options = items.map((item) => ({
    value: `${item.type}:${item.id}`,
    label: `${contextTypeLabel(item.type)} · ${item.title}`,
    description: item.type === "feedback" ? item.id : undefined,
    item,
  }));
  return (
    <>
      <SelectMenu
        ariaLabel="关联工作对象"
        placeholder="关联工作对象"
        searchable
        searchPlaceholder="搜索名称或反馈 ID"
        value=""
        onSearchQueryChange={(text) => setQuery(text.trim())}
        onChange={(value) => {
          const option = options.find((option) => option.value === value);
          if (option) onSelect(option.item);
        }}
        options={options}
      />
      {feedback === null && <p role="alert">反馈查询失败，请重新搜索</p>}
      {legacy.status !== "ready" ? (
        <Button type="button" variant="secondary" loading={legacy.status === "loading"} onClick={() => setLegacy({ status: "loading" })}>
          {legacy.status === "failed" ? "重新加载目标、指标和任务" : "加载目标、指标和任务"}
        </Button>
      ) : !legacy.options.length && <p>没有可关联的目标、指标或任务</p>}
    </>
  );
}
