import { lazy, Suspense } from "react";
import type { PlateEditorProps } from "./plate-editor-internal";

const LazyPlateEditorInternal = lazy(() =>
  import("./plate-editor-internal").then((m) => ({
    default: m.PlateEditorInternal,
  })),
);

export function PlateEditor(props: PlateEditorProps) {
  return (
    <Suspense
      fallback={<div className="p-4 text-muted-foreground">読み込み中...</div>}
    >
      <LazyPlateEditorInternal {...props} />
    </Suspense>
  );
}
