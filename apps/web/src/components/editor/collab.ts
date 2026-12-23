import { HocuspocusProvider } from "@hocuspocus/provider";
import { YjsPlugin } from "@platejs/yjs/react";
import type { PlateEditor } from "platejs/react";
import { apiUrl } from "@/lib/api";

export function collabUrl(): string {
  const url = new URL(apiUrl("/api/collab"), window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export interface CursorData extends Record<string, unknown> {
  name: string;
  color: string;
}

export function createCursorData(name: string): CursorData {
  const hue = Math.floor(Math.random() * 360);
  return { name, color: `hsl(${hue} 70% 40%)` };
}

export function getHocuspocusProviders(
  editor: PlateEditor,
): HocuspocusProvider[] {
  return editor
    .getOptions(YjsPlugin)
    ._providers.flatMap((wrapper) =>
      "provider" in wrapper && wrapper.provider instanceof HocuspocusProvider
        ? [wrapper.provider]
        : [],
    );
}
