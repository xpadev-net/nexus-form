import { YjsPlugin } from "@platejs/yjs/react";
import { Plate, usePlateEditor } from "platejs/react";
import { useEffect, useState } from "react";
import {
  collabUrl,
  createCursorData,
  getHocuspocusProviders,
} from "@/components/editor/collab";
import { EditorKit } from "@/components/editor/editor-kit";
import { RemoteCursors } from "@/components/editor/remote-cursors";
import { ViewerKit } from "@/components/editor/viewer-kit";
import { Editor, EditorContainer } from "@/components/ui/editor";
import { sanitizeFormPlateContentForSave } from "@/lib/rich-text";

export type PlateEditorProps = {
  formId: string;
  shareToken?: string;
  userName: string;
  onChange: (value: string) => void;
  /** サーバーに未反映の変更があるかを通知する */
  onSavingChange: (isSaving: boolean) => void;
  readOnly?: boolean;
};

const REAUTHENTICATE_DELAY_MS = 1_000;

export function PlateEditorInternal({
  formId,
  shareToken,
  userName,
  onChange,
  onSavingChange,
  readOnly = false,
}: PlateEditorProps) {
  const [initialized, setInitialized] = useState(false);
  const [hasSynced, setHasSynced] = useState(false);
  const [isOnline, setIsOnline] = useState(false);
  const [isDenied, setIsDenied] = useState(false);
  const [isViewOnly, setIsViewOnly] = useState(false);
  const [cursor] = useState(() => createCursorData(userName));

  const editor = usePlateEditor(
    {
      plugins: [
        ...(readOnly ? ViewerKit : EditorKit),
        YjsPlugin.configure({
          render: { afterEditable: RemoteCursors },
          options: {
            cursors: { data: cursor },
            onSyncChange: ({ isSynced }) => {
              setIsOnline(isSynced);
              if (isSynced) setHasSynced(true);
            },
            providers: [
              {
                type: "hocuspocus",
                options: {
                  url: collabUrl(),
                  name: formId,
                  token: shareToken ?? "",
                  onAuthenticationFailed: () => setIsDenied(true),
                  // 再認証で権限が下がった場合は編集できないようにする
                  onAuthenticated: ({ scope }) =>
                    setIsViewOnly(scope === "readonly"),
                  onUnsyncedChanges: ({ number }) => onSavingChange(number > 0),
                  // サーバーがこのドキュメントだけを閉じた場合は認証し直す
                  onClose: () => {
                    window.setTimeout(() => {
                      for (const provider of getHocuspocusProviders(editor)) {
                        void provider.authenticate();
                      }
                    }, REAUTHENTICATE_DELAY_MS);
                  },
                },
              },
            ],
          },
        }),
      ],
      // 本文はサーバーから受け取る
      skipInitialization: true,
    },
    [formId, shareToken, readOnly],
  );

  useEffect(() => {
    const { yjs } = editor.getApi(YjsPlugin);
    let providers: ReturnType<typeof getHocuspocusProviders> = [];
    let disposed = false;
    let started = false;
    const destroy = () => {
      providers = getHocuspocusProviders(editor);
      yjs.destroy();
      for (const provider of providers) provider.destroy();
    };
    // StrictMode の二重実行で接続を 2 つ作らないように遅らせる
    const timer = window.setTimeout(() => {
      started = true;
      void yjs.init({ id: formId, value: null }).then(() => {
        if (disposed) destroy();
        else setInitialized(true);
      });
    }, 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (started) destroy();
      onSavingChange(false);
    };
  }, [editor, formId, onSavingChange]);

  const isReady = initialized && hasSynced;

  // 初回同期の本文は準備が整う前に届くため、整った時点で通知する
  useEffect(() => {
    if (!isReady) return;
    onChange(JSON.stringify(sanitizeFormPlateContentForSave(editor.children)));
  }, [isReady, editor, onChange]);

  return (
    <Plate
      editor={editor}
      readOnly={readOnly || isDenied || isViewOnly}
      onChange={({ value }) => {
        if (!isReady) return;
        onChange(JSON.stringify(sanitizeFormPlateContentForSave(value)));
      }}
    >
      {isDenied ? (
        <p role="alert" className="p-4 text-destructive text-sm">
          このフォームを編集できません。権限を確認して再読み込みしてください。
        </p>
      ) : null}
      {isReady && !isOnline && !isDenied ? (
        <p role="status" className="p-4 text-muted-foreground text-sm">
          接続が切れています。再接続すると変更が反映されます。
        </p>
      ) : null}
      {isReady ? (
        <EditorContainer className="min-h-[500px]">
          <Editor variant="fullWidth" />
        </EditorContainer>
      ) : (
        <div role="status" className="p-4 text-muted-foreground">
          {isDenied ? null : "読み込み中..."}
        </div>
      )}
    </Plate>
  );
}
