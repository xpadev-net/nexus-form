import { useRemoteCursorOverlayPositions } from "@slate-yjs/react";
import { type FC, type ReactNode, useRef } from "react";
import type { CursorData } from "@/components/editor/collab";

/** 他の編集者のカーソルと選択範囲を本文に重ねて表示する */
export const RemoteCursors: FC<{ children: ReactNode }> = ({ children }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [cursors] = useRemoteCursorOverlayPositions<CursorData>({
    containerRef,
  });

  return (
    <div ref={containerRef} className="relative">
      {children}
      {cursors.map(({ clientId, data, caretPosition, selectionRects }) => (
        <div key={clientId} aria-hidden className="pointer-events-none">
          {selectionRects.map((rect) => (
            <div
              key={`${rect.top}-${rect.left}`}
              className="absolute opacity-25"
              style={{ ...rect, backgroundColor: data?.color }}
            />
          ))}
          {caretPosition ? (
            <div
              className="absolute w-0.5"
              style={{ ...caretPosition, backgroundColor: data?.color }}
            >
              <span
                className="absolute bottom-full left-0 whitespace-nowrap rounded px-1 text-primary-foreground text-xs"
                style={{ backgroundColor: data?.color }}
              >
                {data?.name}
              </span>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
};
