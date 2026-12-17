import { useCallback, useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { MeResponse } from '../../api/types';
import { getStatusMeta, getTabSessionId } from './labelHelpers';
import { WorkbenchHeader } from './workbench/WorkbenchHeader';
import { WorkbenchToolbar } from './workbench/WorkbenchToolbar';
import { WorkbenchCanvas } from './workbench/WorkbenchCanvas';
import { AnnotationPanel } from './workbench/AnnotationPanel';
import { ImageListDock } from './workbench/ImageListDock';
import { WorkbenchModals } from './workbench/WorkbenchModals';
import { useWorkbenchState } from './workbench/hooks/useWorkbenchState';
import { useWorkbenchRefs } from './workbench/useWorkbenchRefs';
import { useWorkbenchDataset } from './workbench/hooks/useWorkbenchDataset';
import { useImageLoader } from './workbench/hooks/useImageLoader';
import { useCanvasViewport } from './workbench/hooks/useCanvasViewport';
import { useAnnotationMutations } from './workbench/hooks/useAnnotationMutations';
import { useLeaseSync } from './workbench/hooks/useLeaseSync';
import { useAutosave } from './workbench/hooks/useAutosave';
import { useWorkbenchNavigation } from './workbench/hooks/useWorkbenchNavigation';
import { useWorkbenchImageListHeight } from './workbench/hooks/useWorkbenchImageListHeight';
import { useWorkbenchHeaderActions } from './workbench/hooks/useWorkbenchHeaderActions';
import { useShapeEditing } from './workbench/hooks/useShapeEditing';
import { useCanvasDrawing } from './workbench/hooks/useCanvasDrawing';
import { usePointerInteraction } from './workbench/hooks/usePointerInteraction';
import { useKeyboardShortcuts } from './workbench/hooks/useKeyboardShortcuts';
import { useConflictResolution } from './workbench/hooks/useConflictResolution';

export function LabelingWorkbenchPage({ me }: { me: MeResponse }) {
  const { datasetId = '' } = useParams();
  // App's route does not key the workbench by datasetId. Remount the inner workbench on dataset
  // change so selection latches, retained snapshots, refs and queries reset completely.
  return <LabelingWorkbenchInner key={datasetId} me={me} datasetId={datasetId} />;
}

function LabelingWorkbenchInner({ me, datasetId }: { me: MeResponse; datasetId: string }) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const rawItem = Number(searchParams.get('item'));
  const initialItemId = Number.isFinite(rawItem) && rawItem > 0 ? rawItem : null;
  const clientSessionId = useMemo(() => getTabSessionId(), []);

  const state = useWorkbenchState(initialItemId);
  const refs = useWorkbenchRefs(clientSessionId);
  const {
    statusFilter,
    pageOffset,
    selectedId,
    tool,
    setTool,
    useDefaultLabel,
    setUseDefaultLabel,
    defaultClass,
    setDefaultClass,
    autoSave,
    setAutoSave,
    showMaskOverlay,
    setShowMaskOverlay,
    zoom,
    setZoom,
    pan,
    setPan,
    imgRes,
    imgLoadState,
    setImgReloadKey,
    draft,
    undoStack,
    redoStack,
    isDirty,
    selectedIdx,
    setSelectedIdx,
    setHoverHandle,
    setHoverVertex,
    hiddenSet,
    setHiddenSet,
    setTwoClickAnchor,
    drawingPoly,
    setDrawingPoly,
    cursorNorm,
    setCursorNorm,
    setCursorLocal,
    canvasCursor,
    toastMsg,
  } = state;
  const setToastMsg = state.setToastMsg;

  const notify = useCallback(
    (msg: string) => {
      setToastMsg(msg);
    },
    [setToastMsg],
  );

  useEffect(() => {
    refs.mountedRef.current = true;
    return () => {
      refs.mountedRef.current = false;
    };
  }, [refs.mountedRef]);

  const {
    dataset,
    items,
    isSeg,
    totalMatched,
    currentIdx,
    activeItem,
    retainedItem,
    isRetainedActive,
    retainedReadOnly,
    clearRetainedSnapshot,
    lockedByOther,
    lockOwnerDisplay,
    isSameUserOtherTab,
    canvasReady,
    editBlocked,
    patchItemInCache,
    clsLabelOf,
  } = useWorkbenchDataset({ state, refs, datasetId, me, clientSessionId, notify, qc });

  // Retained snapshots whose server lease claim is still unverified (or that were deliberately
  // released / are in_review or approved) are read-only across every interaction path.
  const readOnly = lockedByOther || retainedReadOnly;

  const { imgRef, maskImgRef } = useImageLoader({ state, refs, activeItem });
  useCanvasViewport({ state, refs, imgRef, activeItemId: activeItem?.id ?? null });

  const mutations = useAnnotationMutations({
    state,
    refs,
    datasetId,
    statusFilter,
    pageOffset,
    activeItem,
    dataset,
    draft,
    clientSessionId,
    isSeg,
    qc,
    notify,
    historyOpen: state.historyOpen,
    patchItemInCache,
    clearRetainedSnapshot,
  });
  const { historyQ, releaseMut, submitMut, reviewMut, rollbackMut, updateClassesMut, createOrFindClass } = mutations;

  useLeaseSync({ state, refs, activeItem, isRetained: isRetainedActive, me, clientSessionId, notify });
  const { handleSubmitError } = useAutosave({
    state,
    refs,
    me,
    qc,
    notify,
    clearRetainedSnapshot,
  });

  const editing = useShapeEditing({ state, refs, imgRef, isSeg, lockedByOther: readOnly, canvasReady });

  const drawCanvas = useCanvasDrawing({
    state,
    refs,
    imgRef,
    maskImgRef,
    isSeg,
    lockedByOther: readOnly,
    clsLabelOf,
  });

  const imageListHeight = useWorkbenchImageListHeight(datasetId);
  const navigation = useWorkbenchNavigation({
    state,
    refs,
    activeItem,
    items,
    currentIdx,
    totalMatched,
    datasetId,
    clientSessionId,
    isDirty,
    autoSave,
    lockedByOther: readOnly,
    canvasReady,
    submitMut,
    reviewMut,
    handleSubmitError,
    notify,
    qc,
    clearRetainedSnapshot,
  });
  const {
    saveDraftNow,
    switchToItem,
    discardPendingSwitch,
    saveAndSwitch,
    handleStatusFilterChange,
    changePage,
    claimNextAndSelect,
    goPrev,
    goNext,
    verifyAndNext,
    hasPrevPage,
    hasNextPage,
  } = navigation;

  const pointer = usePointerInteraction({
    state,
    refs,
    isSeg,
    lockedByOther: readOnly,
    canvasReady,
    editing,
    drawCanvas,
  });

  useKeyboardShortcuts({
    state,
    classes: dataset?.classes,
    isSeg,
    lockedByOther: readOnly,
    canvasReady,
    editing,
    navigation: { saveDraftNow, goPrev, goNext, claimNextAndSelect, verifyAndNext },
  });

  const conflict = useConflictResolution({
    state,
    refs,
    isSeg,
    clientSessionId,
    qc,
    patchItemInCache,
    submitMut,
    handleSubmitError,
    notify,
  });

  // Keep refs in sync with the latest render for event handlers and detached saves.
  refs.draftRef.current = draft;
  refs.currentItemIdRef.current = activeItem?.id ?? null;
  refs.clientSessionIdRef.current = clientSessionId;
  refs.latestSaveRef.current = {
    itemId: activeItem?.id ?? null,
    taskType: dataset?.task_type,
    boxes: draft.boxes,
    polygons: draft.polygons,
    baseVersion: refs.loadedVersionRef.current,
    clientSessionId,
    hasLease: refs.hasLeaseRef.current,
    isDirty,
    autoSave,
    lockedByOther: readOnly,
    datasetId,
    status: activeItem?.status || '',
  };

  const { leaveTo, takeoverSameTab, forceTakeover, submitForReview, markNeedsChanges } = useWorkbenchHeaderActions({
    state,
    refs,
    activeItem,
    datasetId,
    clientSessionId,
    isDirty,
    autoSave,
    lockedByOther: readOnly,
    navigate,
    qc,
    patchItemInCache,
    submitMut,
    reviewMut,
    releaseMut,
    handleSubmitError,
    navigation,
    notify,
  });

  const shapesCount = isSeg ? draft.polygons.length : draft.boxes.length;
  const allHidden = shapesCount > 0 && hiddenSet.size >= shapesCount;
  const statusMeta = getStatusMeta(activeItem?.status);
  const selectedBox = !isSeg && selectedIdx !== null ? draft.boxes[selectedIdx] : undefined;

  const toggleHideAll = () => {
    if (allHidden) {
      setHiddenSet(new Set());
    } else {
      setHiddenSet(new Set(Array.from({ length: shapesCount }, (_, i) => i)));
    }
  };
  const toggleHidden = (idx: number) => {
    setHiddenSet((s) => {
      const next = new Set(s);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };
  const selectShapeRow = (idx: number) => {
    if (!readOnly) setTool('edit');
    setSelectedIdx(idx);
  };
  const openShapePickerFromList = (idx: number, clientX: number, clientY: number, canEditActions: boolean) => {
    if (readOnly) return;
    setTool('edit');
    setSelectedIdx(idx);
    editing.openPickerForShape(idx, clientX, clientY, false, canEditActions);
  };

  const modeHint = lockedByOther
    ? isSameUserOtherTab
      ? '只读模式：当前图片已在另一标签页编辑，点击上方「在此标签页接管」即可编辑 · Alt+拖拽可平移画布'
      : `只读模式：当前图片正由 @${lockOwnerDisplay} 编辑，点击上方「领下一张空闲图」继续标注`
    : retainedReadOnly
      ? '只读模式：正在校验当前保留样本的编辑租约，或该样本已提交/审核，暂不可编辑'
      : isSeg
      ? tool === 'draw'
        ? '画区域模式：左键逐点描边，点起点或双击/Enter 闭合 · Backspace 退一点 · E 切换编辑'
        : '编辑模式：拖拽顶点调整轮廓或中心移动 · 右键/双击改标签 · W 继续画区域'
      : tool === 'draw'
        ? '画框模式：按住拖拽或两次点击画框 · E 切换编辑 · A/D 切图 · Space 通过'
        : '编辑模式：拖拽框体移动或拖拽 8 个角边点缩放 · 右键/双击改标签 · W 继续画框';

  return (
    <div className="mp-workbench h-[calc(100vh-var(--topbar-h))] flex flex-col bg-[var(--bg-deep)] select-none">
      <WorkbenchHeader
        me={me}
        datasetId={datasetId}
        datasetName={dataset?.name || datasetId}
        activeItem={activeItem}
        pageOffset={pageOffset}
        currentIdx={currentIdx}
        totalMatched={totalMatched}
        itemsLength={items.length}
        statusMeta={statusMeta}
        isDirty={isDirty}
        submitPending={submitMut.isPending}
        reviewPending={reviewMut.isPending}
        lockedByOther={lockedByOther}
        isSameUserOtherTab={isSameUserOtherTab}
        lockOwnerDisplay={lockOwnerDisplay}
        toastMsg={toastMsg}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        editBlocked={editBlocked}
        onNavigateBack={() => void leaveTo('/datasets')}
        onNavigateOrganize={() => void leaveTo(`/datasets/${encodeURIComponent(datasetId)}/organize`)}
        onTakeoverSameTab={() => void takeoverSameTab()}
        onClaimNext={() => void claimNextAndSelect()}
        onForceTakeover={() => void forceTakeover()}
        onUndo={editing.undo}
        onRedo={editing.redo}
        onSubmitReview={() => void submitForReview()}
        onMarkNeedsChanges={() => void markNeedsChanges()}
        onOpenHistory={() => state.setHistoryOpen(true)}
        onOpenShortcuts={() => state.setShortcutsOpen(true)}
      />

      <div className="flex-1 min-h-0 flex">
        <WorkbenchToolbar
          isSeg={isSeg}
          hasPrevPage={hasPrevPage}
          hasNextPage={hasNextPage}
          currentIdx={currentIdx}
          itemsLength={items.length}
          editBlocked={editBlocked}
          tool={tool}
          isDirty={isDirty}
          hasActiveItem={Boolean(activeItem)}
          selectedIdx={selectedIdx}
          submitPending={submitMut.isPending}
          reviewPending={reviewMut.isPending}
          showMaskOverlay={showMaskOverlay}
          onPrev={goPrev}
          onNext={goNext}
          onClaimNext={() => void claimNextAndSelect()}
          onSelectDrawTool={() => {
            setTool('draw');
            setHoverHandle(null);
            setHoverVertex(null);
          }}
          onSelectEditTool={() => {
            setTool('edit');
            setTwoClickAnchor(null);
            setDrawingPoly([]);
          }}
          onSave={() => void saveDraftNow()}
          onVerify={() => void verifyAndNext()}
          onDuplicate={() => {
            if (selectedIdx !== null) editing.duplicateShape(selectedIdx);
          }}
          onDelete={() => {
            if (selectedIdx !== null) editing.deleteShape(selectedIdx);
          }}
          onZoomIn={() => setZoom((z) => Math.min(8, Number((z * 1.2).toFixed(2))))}
          onZoomOut={() => setZoom((z) => Math.max(0.25, Number((z / 1.2).toFixed(2))))}
          onFit={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
          onToggleMask={() => setShowMaskOverlay((v) => !v)}
        />

        <WorkbenchCanvas
          activeItem={activeItem}
          canvasWrapRef={refs.canvasWrapRef}
          canvasRef={refs.canvasRef}
          canvasReady={canvasReady}
          canvasCursor={canvasCursor}
          imgLoadState={imgLoadState}
          imgRes={imgRes}
          zoom={zoom}
          cursorNorm={cursorNorm}
          selectedBox={selectedBox}
          isSeg={isSeg}
          drawingPoly={drawingPoly}
          modeHint={modeHint}
          onPointerDown={pointer.handlePointerDown}
          onPointerMove={pointer.handlePointerMove}
          onPointerUp={pointer.handlePointerUp}
          onPointerLeave={() => {
            setCursorLocal(null);
            setCursorNorm(null);
            setHoverHandle(null);
            setHoverVertex(null);
          }}
          onDoubleClick={pointer.handleDoubleClick}
          onContextMenu={pointer.handleContextMenu}
          onRetryImage={() => setImgReloadKey((k) => k + 1)}
          onFinishPolygon={() => editing.finishPolygon()}
          onCancelPolygon={() => setDrawingPoly([])}
          onResetZoom={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
        />

        <aside
          ref={imageListHeight.containerRef}
          className="w-72 shrink-0 border-l border-[var(--border)] bg-[var(--bg-deep)] flex flex-col min-h-0 overflow-hidden"
        >
          <AnnotationPanel
            dataset={dataset}
            useDefaultLabel={useDefaultLabel}
            onUseDefaultLabelChange={setUseDefaultLabel}
            defaultClass={defaultClass}
            onDefaultClassChange={setDefaultClass}
            autoSave={autoSave}
            onAutoSaveChange={setAutoSave}
            onOpenClassesModal={() => state.setClassesModalOpen(true)}
            isSeg={isSeg}
            shapesCount={shapesCount}
            allHidden={allHidden}
            draft={draft}
            hiddenSet={hiddenSet}
            selectedIdx={selectedIdx}
            lockedByOther={readOnly}
            clsLabelOf={clsLabelOf}
            onToggleHideAll={toggleHideAll}
            onToggleHidden={toggleHidden}
            onSelectRow={selectShapeRow}
            onOpenShapePicker={openShapePickerFromList}
            onDuplicate={editing.duplicateShape}
            onDelete={editing.deleteShape}
          />
          <div
            {...imageListHeight.separatorProps}
            title="拖动调整图片列表高度（方向键微调）"
            className={`group h-2 shrink-0 cursor-row-resize touch-none select-none flex items-center justify-center border-y border-[var(--border)] bg-[var(--bg-deep)] hover:bg-[var(--accent-soft)] focus-visible:outline-none focus-visible:bg-[var(--accent-soft)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ${
              imageListHeight.dragging ? 'bg-[var(--accent-soft)]' : ''
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-[2px] w-10 rounded-full ${
                imageListHeight.dragging
                  ? 'bg-[var(--accent)]'
                  : 'bg-[var(--border)] group-hover:bg-[var(--accent)]'
              }`}
            />
          </div>
          <ImageListDock
            items={items}
            retainedItem={retainedItem}
            height={imageListHeight.height}
            selectedId={selectedId}
            pageOffset={pageOffset}
            totalMatched={totalMatched}
            statusFilter={statusFilter}
            meLogin={me.login}
            clientSessionId={clientSessionId}
            hasPrevPage={hasPrevPage}
            hasNextPage={hasNextPage}
            fileBtnRefs={refs.fileBtnRefs}
            onStatusFilterChange={(next) => void handleStatusFilterChange(next)}
            onSelectItem={(id) => void switchToItem(id)}
            onChangePage={(offset, select) => void changePage(offset, select)}
          />
        </aside>
      </div>

      <WorkbenchModals
        state={state}
        refs={refs}
        dataset={dataset}
        isSeg={isSeg}
        activeItem={activeItem}
        history={historyQ.data?.history || []}
        lockedByOther={readOnly}
        submitPending={submitMut.isPending}
        updateClassesPending={updateClassesMut.isPending}
        createOrFindClass={createOrFindClass}
        updateClasses={async (opts) => updateClassesMut.mutateAsync(opts)}
        rollbackMutate={(ver) => rollbackMut.mutate(ver)}
        editing={editing}
        conflict={conflict}
        discardPendingSwitch={discardPendingSwitch}
        saveAndSwitch={saveAndSwitch}
        notify={notify}
      />
    </div>
  );
}
