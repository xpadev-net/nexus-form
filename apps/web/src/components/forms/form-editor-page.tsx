import { useParams } from "@tanstack/react-router";
import { PlateEditor } from "@/components/editor/plate-editor";
import { FormDeletionModal } from "@/components/forms/form-deletion-modal";
import { FormDuplicateModal } from "@/components/forms/form-duplicate-modal";
import { EditorHeaderSection } from "@/components/forms/form-editor-page/editor-header-section";
import { FormSettingsTab } from "@/components/forms/form-editor-page/form-settings-tab";
import { useFormEditorPageModel } from "@/components/forms/form-editor-page/use-form-editor-page-model";
import { FormNotFoundPage } from "@/components/forms/form-not-found-page";
import { FormResponsesContent } from "@/components/forms/form-responses-page";
import { FormSharingSection } from "@/components/forms/form-sharing-section";
import { FormValidationRulesPage } from "@/components/forms/form-validation-rules-page";
import { Tabs, TabsContent } from "@/components/ui/tabs";

export function FormEditorPage() {
  const { id } = useParams({ from: "/_authenticated/forms/$id/edit" });
  const model = useFormEditorPageModel(id);

  if (model.isFormLoading || model.isContentLoading) {
    return (
      <div
        className="rounded-lg border bg-card p-6"
        role="status"
        aria-live="polite"
      >
        読み込み中...
      </div>
    );
  }

  if (model.isNotFound) {
    return (
      <FormNotFoundPage
        description="このフォームは存在しないか、編集権限がありません。"
        homeActionLabel="フォーム一覧へ戻る"
        showHomeAction
      />
    );
  }

  if (model.isFormError || model.isContentError) {
    return (
      <section className="rounded-lg border bg-card p-6 text-destructive">
        フォームの読み込みに失敗しました。再読み込みしてください。
      </section>
    );
  }

  return (
    <Tabs
      value={model.activeTab}
      onValueChange={model.handleTabChange}
      className="gap-4"
    >
      <EditorHeaderSection
        canEditForm={model.canEditForm}
        canViewResponses={model.canViewResponses}
        formId={id}
        formTitle={model.formData?.title ?? "フォームエディタ"}
        formStatus={model.formStatus}
        hasFormData={Boolean(model.formData)}
        isSaving={model.isSaving}
        isTitleSaving={model.isTitlePending}
        publicId={model.formData?.publicId}
        titleSaveFailureCount={model.titleSaveFailureCount}
        onTitleBlur={model.formData ? model.updateTitle : undefined}
        onTitleDraftChange={model.updateTitleDraft}
        onPublishStatusChange={model.handlePublishStatusChange}
        onResetSuccess={model.refetchContent}
      />

      {/* タブを切り替えても接続を保つ */}
      <TabsContent
        value="editor"
        className="space-y-4"
        forceMount
        hidden={model.activeTab !== "editor"}
      >
        <section className="rounded-lg border bg-card shadow-sm">
          <PlateEditor
            key={`${id}-${model.canEditForm ? "editable" : "read-only"}`}
            formId={id}
            shareToken={model.shareToken}
            userName={model.userName}
            onChange={model.handleContentChange}
            onSavingChange={model.handleSavingChange}
            readOnly={!model.canEditForm}
          />
        </section>
      </TabsContent>

      {model.canEditForm ? (
        <FormSettingsTab
          formId={id}
          publicId={model.formData?.publicId}
          formTitle={model.formData?.title ?? "フォーム"}
          formDescription={model.formData?.description ?? undefined}
          plateContent={model.draftContent}
          isArchived={model.formStatus === "ARCHIVED"}
          archiveLoading={model.isArchivePending}
          duplicateLoading={model.isDuplicatePending}
          onArchive={model.archiveForm}
          onUnarchive={model.unarchiveForm}
          onDuplicate={() => model.setShowDuplicateModal(true)}
          onDelete={() => model.setShowDeleteModal(true)}
        />
      ) : null}

      {model.canEditForm ? (
        <TabsContent value="validation">
          <section className="rounded-lg border bg-card p-6 shadow-sm">
            <FormValidationRulesPage
              formId={id}
              plateContent={model.draftContent}
            />
          </section>
        </TabsContent>
      ) : null}

      {model.canEditForm ? (
        <TabsContent value="sharing">
          <section className="rounded-lg border bg-card p-6 shadow-sm">
            <FormSharingSection
              formId={id}
              plateContent={model.draftContent}
              publicId={model.formData?.publicId}
            />
          </section>
        </TabsContent>
      ) : null}

      {model.canViewResponses ? (
        <TabsContent
          value="responses"
          forceMount
          hidden={model.activeTab !== "responses"}
          aria-hidden={model.activeTab !== "responses"}
        >
          {model.responsesEverActive ? (
            <FormResponsesContent
              formId={id}
              shareToken={model.shareToken}
              canManageResponses={model.canEditForm}
            />
          ) : null}
        </TabsContent>
      ) : null}

      <FormDeletionModal
        open={model.showDeleteModal}
        title={model.formData?.title}
        isDeleting={model.isDeletePending}
        onConfirm={model.deleteForm}
        onClose={() => model.setShowDeleteModal(false)}
      />
      <FormDuplicateModal
        open={model.showDuplicateModal}
        sourceTitle={model.titleDraft.trim() || model.formData?.title}
        isDuplicating={model.isDuplicatePending}
        onConfirm={model.duplicateForm}
        onClose={() => model.setShowDuplicateModal(false)}
      />
    </Tabs>
  );
}
