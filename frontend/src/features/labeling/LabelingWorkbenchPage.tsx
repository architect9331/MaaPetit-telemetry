import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { DatasetInfo, MeResponse } from '../../api/types';
import { getStatusMeta, getTabSessionId } from './labelHelpers';
import { useCanvasDrawing } from './workbench/canvas/useCanvasDrawing';
import { useCanvasViewport } from './workbench/canvas/useCanvasViewport';
import { useImageLoader } from './workbench/canvas/useImageLoader';
import { usePointerInteraction } from './workbench/canvas/usePointerInteraction';
import { useShapeEditing } from './workbench/canvas/useShapeEditing';
import { useWorkbenchDataset } from './workbench/dataset/useWorkbenchDataset';
import { useSubmitErrorHandler } from './workbench/draft/errorRouting';
import { useAnnotationMutations } from './workbench/draft/useAnnotationMutations';
import { useAutosave } from './workbench/draft/useAutosave';
import { useConflictResolution } from './workbench/draft/useConflictResolution';
import { useDraftRuntime, useDraftRuntimeSync } from './workbench/draft/useDraftRuntime';
import { useDraftSync } from './workbench/draft/useDraftSync';
import { useWorkbenchHeaderActions } from './workbench/navigation/useWorkbenchHeaderActions';
import { useWorkbenchNavigation } from './workbench/navigation/useWorkbenchNavigation';
import { canEditApprovedItem, getReviewReadiness, isDraftSaveBlocked } from './workbench/session/leaseUtils';
import { useWorkbenchLease } from './workbench/session/useWorkbenchLease';
import { useWorkbenchState, type WorkbenchState } from './workbench/session/useWorkbenchState';
import { useKeyboardShortcuts } from './workbench/shortcuts/useKeyboardShortcuts';
import type { DragStateOrNull } from './workbench/types';
import { getModeHint } from './workbench/ui/getModeHint';
import { WorkbenchPageView } from './workbench/ui/WorkbenchPageView';

function useWorkbenchUiEffects({
  state,
  dataset,
  fileBtnRefs,
  pickerInputRef,
}: {
  state: WorkbenchState;
  dataset: DatasetInfo | undefined;
  fileBtnRefs: RefObject<Record<number, HTMLButtonElement | null>>;
  pickerInputRef: RefObject<HTMLInputElement | null>;
}) {
  useEffect(() => {
    if (state.selectedId !== null) fileBtnRefs.current[state.selectedId]?.scrollIntoView({ block: 'nearest' });
  }, [fileBtnRefs, state.selectedId]);

  useEffect(() => {
    if (dataset?.classes && dataset.classes.length > 0 && !dataset.classes.some((c) => c.id === state.defaultClass)) {
      state.setDefaultClass(dataset.classes[0].id);
    }
  }, [dataset, state.defaultClass, state.setDefaultClass]);

  useEffect(() => {
    if (!state.labelPicker) return;
    const t = window.setTimeout(() => pickerInputRef.current?.focus(), 16);
    return () => window.clearTimeout(t);
  }, [pickerInputRef, state.labelPicker]);

  useEffect(() => {
    if (state.classesModalOpen && dataset) {
      const next: Record<number, string> = {};
      dataset.classes.forEach((c) => {
        next[c.id] = c.label || c.name;
      });
      state.setClassEdits(next);
      state.setClassError('');
      state.setNewClassInput('');
    }
  }, [state.classesModalOpen, dataset, state.setClassEdits, state.setClassError, state.setNewClassInput]);
}

export function LabelingWorkbenchPage({ me }: { me: MeResponse }) {
  const { datasetId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const rawItem = Number(searchParams.get('item'));
  const initialItemId = Number.isFinite(rawItem) && rawItem > 0 ? rawItem : null;
  const clientSessionId = useMemo(() => getTabSessionId(), []);

  const state = useWorkbenchState(initialItemId, datasetId, me.login);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pickerInputRef = useRef<HTMLInputElement | null>(null);
  const fileBtnRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const dragRef = useRef<DragStateOrNull>(null);

  const notify = useCallback((msg: string) => state.setToastMsg(msg), [state.setToastMsg]);
  const runtime = useDraftRuntime(clientSessionId);

  const {
    dataset,
    items,
    isSeg,
    totalMatched,
    hasItemsPage,
    currentIdx,
    pageActiveItem,
    patchItemInCache,
    patchClassesInCache,
    clsLabelOf,
  } = useWorkbenchDataset({
    datasetId,
    statusFilter: state.statusFilter,
    listScope: state.listScope,
    clientSessionId,
    pageOffset: state.pageOffset,
    setPageOffset: state.setPageOffset,
    selectedId: state.selectedId,
    qc,
  });

  const handleAutoClaimed = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [datasetId, qc]);

  const session = useWorkbenchLease({
    datasetId,
    clientSessionId,
    meLogin: me.login,
    selectedId: state.selectedId,
    setSelectedId: state.setSelectedId,
    pendingLocateId: state.pendingLocateId,
    setPendingLocateId: state.setPendingLocateId,
    pageActiveItem,
    items,
    hasItemsPage,
    isDirty: state.isDirty,
    notify,
    patchPageItem: patchItemInCache,
    onServerVersion: runtime.syncServerVersion,
    onAutoClaimed: handleAutoClaimed,
  });

  const activeItem = session.activeItem;
  const canvasReady = state.imgLoadState === 'ready';
  const canReview = Boolean(me.permissions.annotation_review);
  const canEditApproved = canEditApprovedItem(activeItem, me.login, canReview);
  const approvedEditUnlocked = session.approvedEditUnlocked;
  const canManageClasses = Boolean(me.permissions.dataset_manage);
  const readOnly = session.annotationReadOnly;
  const editBlocked = readOnly || (activeItem !== undefined && !canvasReady);
  const saveBlocked = isDraftSaveBlocked({
    lockedByOther: session.lockedByOther,
    statusViewOnly: activeItem?.status === 'approved' && !approvedEditUnlocked,
    leaseInvalid: session.leaseInvalid,
    needsRevalidation: session.needsRevalidation,
  });
  const reviewReadiness = getReviewReadiness({
    hasReviewPermission: canReview,
    status: activeItem?.status,
    canvasReady,
    lockedByOther: session.lockedByOther,
    retainedReadOnly: session.retainedReadOnly,
    leaseState: session.leaseState,
    needsRevalidation: session.needsRevalidation,
    leaseInvalid: session.leaseInvalid,
  });
  const verifyBlocked =
    !activeItem ||
    (activeItem.status === 'approved' && !approvedEditUnlocked) ||
    (activeItem.status === 'in_review' && !state.isDirty && canReview
      ? !reviewReadiness.canReviewItem
      : editBlocked);

  useDraftRuntimeSync(runtime, {
    itemId: activeItem?.id ?? null,
    taskType: dataset?.task_type,
    draft: state.draft,
    clientSessionId,
    hasLease: session.hasLease,
    isDirty: state.isDirty,
    autoSave: state.autoSave,
    lockedByOther: session.lockedByOther,
    saveBlocked,
    needsRevalidation: session.needsRevalidation,
    datasetId,
    status: activeItem?.status || '',
    approvedEditable: approvedEditUnlocked,
  });

  useDraftSync({ state, runtime, activeItem, isDirty: state.isDirty });

  const handleSubmitError = useSubmitErrorHandler({
    runtime,
    session,
    qc,
    notify,
    setConflictModal: state.setConflictModal,
  });

  const mutations = useAnnotationMutations({
    state,
    runtime,
    session,
    datasetId,
    activeItem,
    dataset,
    clientSessionId,
    qc,
    notify,
    historyOpen: state.historyOpen,
    patchClassesInCache,
    handleSubmitError,
  });
  const { historyQ, releaseMut, submitMut, reviewMut, rollbackMut, updateClassesMut, createOrFindClass } = mutations;

  useAutosave({ runtime, session, me, qc, notify, setIsDirty: state.setIsDirty, handleSubmitError });

  const { imgRef, maskImgRef } = useImageLoader({
    datasetId,
    state,
    canvasRef,
    canvasWrapRef,
    activeItem,
    nextItem: currentIdx >= 0 ? items[currentIdx + 1] : undefined,
  });
  useCanvasViewport({ state, canvasRef, imgRef, activeItemId: activeItem?.id ?? null });

  const editing = useShapeEditing({ state, runtime, canvasRef, imgRef, isSeg, readOnly, canvasReady });

  const drawCanvas = useCanvasDrawing({
    state,
    canvasRef,
    dragRef,
    imgRef,
    maskImgRef,
    isSeg,
    readOnly,
    classes: dataset?.classes,
    clsLabelOf,
  });

  const pointer = usePointerInteraction({
    state,
    runtime,
    dragRef,
    activeItemId: activeItem?.id ?? null,
    isSeg,
    readOnly,
    canvasReady,
    editing,
    drawCanvas,
  });

  const navigation = useWorkbenchNavigation({
    state,
    runtime,
    session,
    activeItem,
    items,
    hasItemsPage,
    currentIdx,
    totalMatched,
    datasetId,
    clientSessionId,
    canReview,
    canReviewItem: reviewReadiness.canReviewItem,
    isDirty: state.isDirty,
    autoSave: state.autoSave,
    saveBlocked,
    readOnly,
    canvasReady,
    submitMut,
    reviewMut,
    handleSubmitError,
    cancelActiveDrag: pointer.cancelActiveDrag,
    notify,
    qc,
  });

  const conflict = useConflictResolution({
    state,
    runtime,
    session,
    isSeg,
    clientSessionId,
    qc,
    submitMut,
    handleSubmitError,
    notify,
    onReviewAdvance: (itemId) => navigation.advanceAfterComplete(itemId),
  });

  const headerActions = useWorkbenchHeaderActions({
    state,
    runtime,
    session,
    activeItem,
    datasetId,
    clientSessionId,
    isDirty: state.isDirty,
    autoSave: state.autoSave,
    readOnly,
    saveBlocked,
    canEditApproved,
    canReviewItem: reviewReadiness.canReviewItem,
    navigate,
    qc,
    submitMut,
    reviewMut,
    releaseMut,
    handleSubmitError,
    saveDraftNow: navigation.saveDraftNow,
    advanceAfterComplete: navigation.advanceAfterComplete,
    cancelActiveDrag: pointer.cancelActiveDrag,
    notify,
  });

  useWorkbenchUiEffects({ state, dataset, fileBtnRefs, pickerInputRef });

  const shapesCount = isSeg ? state.draft.polygons.length : state.draft.boxes.length;
  const allHidden = shapesCount > 0 && state.hiddenSet.size >= shapesCount;

  const toggleHideAll = useCallback(() => {
    if (shapesCount === 0) return;
    state.setHiddenSet(allHidden ? new Set() : new Set(Array.from({ length: shapesCount }, (_, i) => i)));
  }, [allHidden, shapesCount, state.setHiddenSet]);

  const cycleBrightness = useCallback(() => {
    state.setBrightLevel((prev) => {
      const next = ((prev + 1) % 3) as 0 | 1 | 2;
      notify(next === 0 ? '暗图提亮：关闭（原图）' : next === 1 ? '暗图提亮：140%（仅预览）' : '暗图提亮：180%（仅预览）');
      return next;
    });
  }, [notify, state.setBrightLevel]);

  useKeyboardShortcuts({
    state,
    classes: dataset?.classes,
    isSeg,
    readOnly,
    verifyBlocked,
    canvasReady,
    editing,
    cancelActiveDrag: pointer.cancelActiveDrag,
    navigation,
    onToggleHideAll: toggleHideAll,
    onCycleBrightness: cycleBrightness,
  });

  const handleDiscardPending = () => {
    runtime.baseDirtyRef.current = false;
    state.setIsDirty(false);
    if (state.pendingSwitchId !== null) {
      const tid = state.pendingSwitchId;
      state.setPendingSwitchId(null);
      session.clearRetainedSnapshot(activeItem?.id);
      if (activeItem) session.releaseLeaseForSwitch(tid, activeItem.id);
      state.setSelectedId(tid);
      return;
    }
    const action = state.pendingDiscardAction;
    state.setPendingDiscardAction(null);
    if (action) void action();
  };

  const handleSaveAndSwitch = async () => {
    if (state.pendingSwitchId === null) return;
    const tid = state.pendingSwitchId;
    const ok = await navigation.saveDraftNow(false, false);
    state.setPendingSwitchId(null);
    if (ok) state.setSelectedId(tid);
  };

  const modeHint = getModeHint({
    activeItem,
    lockedByOther: session.lockedByOther,
    isSameUserOtherTab: session.isSameUserOtherTab,
    lockOwnerDisplay: session.lockOwnerDisplay,
    retainedReadOnly: session.retainedReadOnly,
    needsRevalidation: session.needsRevalidation,
    leaseState: session.leaseState,
    leaseInvalid: session.leaseInvalid,
    canReview,
    canReviewItem: reviewReadiness.canReviewItem,
    canEditApproved,
    approvedEditUnlocked,
    isSeg,
    tool: state.tool,
  });

  return (
    <WorkbenchPageView
      me={me}
      dataset={dataset}
      datasetName={dataset?.name || datasetId}
      isSeg={isSeg}
      canReview={canReview}
      canReviewItem={reviewReadiness.canReviewItem}
      canEditApproved={canEditApproved}
      approvedEditUnlocked={approvedEditUnlocked}
      hasRecentDone={state.recentDone.length > 0}
      canManageClasses={canManageClasses}
      items={items}
      activeItem={activeItem}
      selectedId={state.selectedId}
      pageOffset={state.pageOffset}
      currentIdx={currentIdx}
      totalMatched={totalMatched}
      statusFilter={state.statusFilter}
      listScope={state.listScope}
      clientSessionId={clientSessionId}
      hasPrevPage={navigation.hasPrevPage}
      hasNextPage={navigation.hasNextPage}
      statusMeta={getStatusMeta(activeItem?.status)}
      isDirty={state.isDirty}
      submitPending={submitMut.isPending}
      reviewPending={reviewMut.isPending}
      updateClassesPending={updateClassesMut.isPending}
      lockedByOther={session.lockedByOther}
      isSameUserOtherTab={session.isSameUserOtherTab}
      lockOwnerDisplay={session.lockOwnerDisplay}
      leaseState={session.leaseState}
      needsRevalidation={session.needsRevalidation}
      leaseInvalid={session.leaseInvalid}
      readOnly={readOnly}
      editBlocked={editBlocked}
      verifyBlocked={verifyBlocked}
      canvasReady={canvasReady}
      canvasCursor={state.canvasCursor}
      imgLoadState={state.imgLoadState}
      imgRes={state.imgRes}
      zoom={state.zoom}
      cursorNorm={state.cursorNorm}
      selectedBox={!isSeg && state.selectedIdx !== null ? state.draft.boxes[state.selectedIdx] : undefined}
      drawingPoly={state.drawingPoly}
      modeHint={modeHint}
      tool={state.tool}
      useDefaultLabel={state.useDefaultLabel}
      defaultClass={state.defaultClass}
      autoSave={state.autoSave}
      showMaskOverlay={state.showMaskOverlay}
      brightLevel={state.brightLevel}
      draft={state.draft}
      shapesCount={shapesCount}
      allHidden={allHidden}
      hiddenSet={state.hiddenSet}
      selectedIdx={state.selectedIdx}
      canUndo={state.undoStack.length > 0}
      canRedo={state.redoStack.length > 0}
      toastMsg={state.toastMsg}
      labelPicker={state.labelPicker}
      pickerInput={state.pickerInput}
      historyOpen={state.historyOpen}
      history={historyQ.data?.history || []}
      shortcutsOpen={state.shortcutsOpen}
      classesModalOpen={state.classesModalOpen}
      classError={state.classError}
      newClassInput={state.newClassInput}
      classEdits={state.classEdits}
      conflictModal={state.conflictModal}
      unsavedModalOpen={state.pendingSwitchId !== null || state.pendingDiscardAction !== null}
      canSaveUnsaved={!saveBlocked && state.pendingSwitchId !== null}
      canvasWrapRef={canvasWrapRef}
      canvasRef={canvasRef}
      pickerInputRef={pickerInputRef}
      fileBtnRefs={fileBtnRefs}
      clsLabelOf={clsLabelOf}
      onNavigateBack={() => void headerActions.leaveTo('/datasets')}
      onNavigateOrganize={() => void headerActions.leaveTo(`/datasets/${encodeURIComponent(datasetId)}/organize`)}
      onStartEditApproved={() => void headerActions.startEditApproved()}
      onGoLastLabeled={() => void navigation.goLastLabeled()}
      onTakeoverSameTab={() => void headerActions.takeoverSameTab()}
      onClaimNext={() => void navigation.claimNextAndSelect()}
      onForceTakeover={() => void headerActions.forceTakeover()}
      onRetryClaim={session.retryClaim}
      onUndo={() => {
        pointer.cancelActiveDrag();
        editing.undo();
      }}
      onRedo={() => {
        pointer.cancelActiveDrag();
        editing.redo();
      }}
      onSubmitReview={() => void headerActions.submitForReview()}
      onMarkNeedsChanges={() => void headerActions.markNeedsChanges()}
      onOpenHistory={() => state.setHistoryOpen(true)}
      onCloseHistory={() => state.setHistoryOpen(false)}
      onOpenShortcuts={() => state.setShortcutsOpen(true)}
      onCloseShortcuts={() => state.setShortcutsOpen(false)}
      onOpenClassesModal={() => state.setClassesModalOpen(true)}
      onCloseClassesModal={() => state.setClassesModalOpen(false)}
      onPrev={navigation.goPrev}
      onNext={navigation.goNext}
      onSelectDrawTool={() => {
        pointer.cancelActiveDrag();
        state.setTool('draw');
        state.setHoverHandle(null);
        state.setHoverVertex(null);
        state.setHoverEdge(null);
      }}
      onSelectEditTool={() => {
        pointer.cancelActiveDrag();
        state.setTool('edit');
        state.setTwoClickAnchor(null);
        state.setDrawingPoly([]);
      }}
      onSave={() => void navigation.saveDraftNow()}
      onVerify={() => void navigation.verifyAndNext()}
      onDuplicateSelected={() => {
        if (state.selectedIdx !== null) {
          pointer.cancelActiveDrag();
          editing.duplicateShape(state.selectedIdx);
        }
      }}
      onDeleteSelected={() => {
        if (state.selectedIdx !== null) {
          pointer.cancelActiveDrag();
          editing.deleteShape(state.selectedIdx);
        }
      }}
      onZoomIn={() => state.setZoom((z) => Math.min(8, Number((z * 1.2).toFixed(2))))}
      onZoomOut={() => state.setZoom((z) => Math.max(0.25, Number((z / 1.2).toFixed(2))))}
      onFit={() => {
        state.setZoom(1);
        state.setPan({ x: 0, y: 0 });
      }}
      onToggleMask={() => state.setShowMaskOverlay((v) => !v)}
      onToggleHideAll={toggleHideAll}
      onCycleBrightness={cycleBrightness}
      onPointerDown={pointer.handlePointerDown}
      onPointerMove={pointer.handlePointerMove}
      onPointerUp={pointer.handlePointerUp}
      onPointerCancel={pointer.handlePointerCancel}
      onPointerLeave={() => {
        state.setCursorLocal(null);
        state.setCursorNorm(null);
        state.setHoverHandle(null);
        state.setHoverVertex(null);
        state.setHoverEdge(null);
      }}
      onDoubleClick={pointer.handleDoubleClick}
      onContextMenu={pointer.handleContextMenu}
      onRetryImage={() => state.setImgReloadKey((k) => k + 1)}
      onFinishPolygon={() => editing.finishPolygon()}
      onCancelPolygon={() => state.setDrawingPoly([])}
      onUseDefaultLabelChange={state.setUseDefaultLabel}
      onDefaultClassChange={state.setDefaultClass}
      onAutoSaveChange={state.setAutoSave}
      onToggleHidden={(idx) => {
        state.setHiddenSet((s) => {
          const next = new Set(s);
          if (next.has(idx)) next.delete(idx);
          else next.add(idx);
          return next;
        });
      }}
      onSelectRow={(idx) => {
        if (!readOnly) state.setTool('edit');
        state.setSelectedIdx(idx);
      }}
      onOpenShapePicker={(idx, clientX, clientY, canEditActions) => {
        if (readOnly) return;
        state.setTool('edit');
        state.setSelectedIdx(idx);
        editing.openPickerForShape(idx, clientX, clientY, false, canEditActions);
      }}
      onDuplicateShape={editing.duplicateShape}
      onDeleteShape={editing.deleteShape}
      onStatusFilterChange={(next) => void navigation.handleStatusFilterChange(next)}
      onListScopeChange={(next) => void navigation.handleListScopeChange(next)}
      onSelectItem={(id) => void navigation.switchToItem(id)}
      onChangePage={(offset, select) => void navigation.changePage(offset, select)}
      onPickerInputChange={state.setPickerInput}
      onNewClassInputChange={state.setNewClassInput}
      setClassEdits={state.setClassEdits}
      createOrFindClass={createOrFindClass}
      updateClasses={(opts) => updateClassesMut.mutateAsync(opts)}
      onRollback={(ver) => rollbackMut.mutate(ver)}
      onAssignShapeClass={editing.assignShapeClass}
      onCancelNewPicker={editing.cancelNewPicker}
      onCloseConflictModal={() => {
        if (!submitMut.isPending) state.setConflictModal(null);
      }}
      onAdoptLatest={conflict.adoptLatest}
      onMergeAndSave={() => void conflict.mergeAndSave()}
      onMergeToCanvas={() => void conflict.mergeToCanvas()}
      onOverwrite={() => void conflict.overwrite()}
      onCloseUnsavedModal={() => {
        state.setPendingSwitchId(null);
        state.setPendingDiscardAction(null);
      }}
      onDiscardPending={handleDiscardPending}
      onSaveAndSwitch={() => void handleSaveAndSwitch()}
      notify={notify}
    />
  );
}
