import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { MeResponse } from '../../api/types';
import { getStatusMeta } from './labelHelpers';
import {
  AnnotationPanel,
  ImageListDock,
  WorkbenchCanvas,
  WorkbenchHeader,
  WorkbenchModals,
  WorkbenchToolbar,
  useWorkbenchImageListHeight,
} from './workbench/ui';
import {
  getAnnotationReadOnlyInfo,
  getItemLeaseState,
  getReviewReadiness,
  getTabSessionId,
  useWorkbenchLease,
  useWorkbenchState,
} from './workbench/session';
import { useWorkbenchDataset } from './workbench/dataset';
import {
  allRegionKeys,
  isTargetLocked,
  useAnnotationMutations,
  useAutosave,
  useConflictResolution,
  useDraftActions,
  useDraftRuntime,
  useDraftSync,
} from './workbench/draft';
import {
  useBrushPainting,
  useCanvasDrawing,
  useCanvasRefs,
  useCanvasStateSync,
  useCanvasViewport,
  useImageLoader,
  usePointerInteraction,
  useShapeEditing,
} from './workbench/canvas';
import { useWorkbenchHeaderActions, useWorkbenchNavigation } from './workbench/navigation';
import { useKeyboardShortcuts } from './workbench/shortcuts';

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
  const pickerInputRef = useRef<HTMLInputElement | null>(null);

  const state = useWorkbenchState(initialItemId);
  const draftRuntime = useDraftRuntime(clientSessionId);
  const draftAccess = draftRuntime.access;
  const {
    statusFilter,
    pageOffset,
    selectedId,
    pendingLocateId,
    pendingSwitchId,
    tool,
    setTool,
    brushSize,
    setBrushSize,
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
    selectedTarget,
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    hiddenKeys,
    setHiddenKeys,
    lockedKeys,
    setLockedKeys,
    setTwoClickAnchor,
    drawingPoly,
    setDrawingPoly,
    cursorNorm,
    setCursorNorm,
    setCursorLocal,
    canvasCursor,
    toastMsg,
    setToastMsg,
    historyOpen,
    shortcutsOpen,
    classesModalOpen,
    classError,
    newClassInput,
    classEdits,
    conflictModal,
    labelPicker,
    pickerInput,
  } = state;

  const notify = useCallback(
    (msg: string) => {
      setToastMsg(msg);
    },
    [setToastMsg],
  );

  const { dataset, items, isSeg, totalMatched, hasItemsPage, currentIdx, pageActiveItem, patchItemInCache, patchClassesInCache, clsLabelOf } =
    useWorkbenchDataset({ state, datasetId, clientSessionId, qc });

  const session = useWorkbenchLease({
    datasetId,
    clientSessionId,
    meLogin: me.login,
    selectedId,
    setSelectedId: state.setSelectedId,
    pendingLocateId,
    pageActiveItem,
    items,
    hasItemsPage,
    isDirty,
    notify,
    patchPageItem: patchItemInCache,
    onServerVersion: draftRuntime.noteServerVersion,
  });
  const {
    activeItem,
    retainedItem,
    retainedReadOnly,
    lockedByOther,
    lockOwnerDisplay,
    isSameUserOtherTab,
    leaseState,
    leaseInvalid,
    needsRevalidation,
  } = session;

  // Unified annotation read-only derivation: lock/other-tab, retained verification, released lease
  // (including heartbeat invalidation) and blocked statuses (in_review / approved) all disable
  // annotation writes. Review actions are derived separately below so in_review stays reviewable.
  const readOnlyInfo = getAnnotationReadOnlyInfo({
    status: activeItem?.status,
    lockedByOther,
    retainedReadOnly,
    leaseState,
  });
  const readOnly = readOnlyInfo.readOnly;
  const statusBlocked = readOnlyInfo.statusBlocked;
  const isInReview = activeItem?.status === 'in_review';
  const canvasReady = imgLoadState === 'ready';
  // A review lease may be held by us (`leased`) or deliberately absent with no visible lock
  // (`released`, e.g. right after our own submit); claiming/verifying/locked/retained-unverified/
  // needsRevalidation cannot be reviewed until resolved.
  const { canReview } = getReviewReadiness({
    status: activeItem?.status,
    canvasReady,
    lockedByOther,
    retainedReadOnly,
    leaseState,
    needsRevalidation,
    leaseInvalid,
  });
  const navigationLockedByOther = readOnly && !canReview;
  const editBlocked = readOnly || (activeItem !== undefined && !canvasReady);
  const interactionBlocked = readOnly;

  // Draft saving is blocked only by a real other-lock or a protected status. Transient lease
  // states (`needsRevalidation`, retained verification, released) stay annotation read-only, but
  // dirty drafts must still be safely flushable/guarded instead of silently dropped on leave.
  const saveBlocked = lockedByOther || statusBlocked;
  const leaseHeld = activeItem ? session.isLeaseHeldFor(activeItem.id) : false;

  draftRuntime.syncRenderSnapshot({
    activeItem,
    dataset,
    draft,
    isDirty,
    autoSave,
    lockedByOther,
    saveBlocked,
    needsRevalidation,
    leaseHeld,
    datasetId,
  });

  useDraftSync({ state, runtime: draftRuntime, activeItem, isDirty });

  const suppressServerMask =
    isSeg &&
    (draft.polygons.length > 0 ||
      draft.brush_masks.length > 0 ||
      isDirty ||
      drawingPoly.length > 0 ||
      state.liveBrushRef.current !== null ||
      draftRuntime.strokeActiveRef.current);

  const canvasRefs = useCanvasRefs();
  const { imgRef, maskImgRef } = useImageLoader({
    state,
    refs: canvasRefs,
    activeItem,
    suppressMaskOverlay: suppressServerMask,
  });
  const actualSize = useCallback(() => {
    const cvs = canvasRefs.canvasRef.current;
    if (!cvs || imgRes.w <= 0 || imgRes.h <= 0) return;
    const rect = cvs.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const baseScale = Math.min(
      (rect.width - 48) / Math.max(1, imgRes.w),
      (rect.height - 48) / Math.max(1, imgRes.h),
    );
    if (!Number.isFinite(baseScale) || baseScale <= 0) return;
    const z = Math.max(0.25, Math.min(32, 1 / baseScale));
    setZoom(Number(z.toFixed(4)));
    setPan({ x: 0, y: 0 });
  }, [canvasRefs.canvasRef, imgRes.h, imgRes.w, setPan, setZoom]);
  useCanvasViewport({
    state,
    canvasRef: canvasRefs.canvasRef,
    imgRef,
    activeItemId: activeItem?.id ?? null,
  });
  useCanvasStateSync({ state, activeItemId: activeItem?.id ?? null, interactionBlocked });

  const mutations = useAnnotationMutations({
    state,
    runtime: draftRuntime,
    session,
    datasetId,
    activeItem,
    dataset,
    draft,
    clientSessionId,
    isSeg,
    qc,
    notify,
    historyOpen,
    patchClassesInCache,
  });
  const { historyQ, releaseMut, submitMut, reviewMut, rollbackMut, updateClassesMut, createOrFindClass } = mutations;
  // Annotation editability and review actions are separate: an in_review item is annotation
  // read-only but can still be approved/rejected while its review context is ready. Keep the
  // toolbar/Space guard aligned with verifyAndNext's navigation guard (`navigationLockedByOther`).
  const verifyBlocked =
    !activeItem ||
    submitMut.isPending ||
    reviewMut.isPending ||
    (isInReview ? !canReview : editBlocked);

  const { handleSubmitError } = useAutosave({
    state,
    runtime: draftRuntime,
    session,
    me,
    qc,
    notify,
  });

  const { saveDraftNow } = useDraftActions({
    activeItem,
    lockedByOther: saveBlocked,
    needsRevalidation,
    submitMut,
    handleSubmitError,
    draftAccess,
    notify,
    getActivationEpoch: () => draftRuntime.activationEpochRef.current,
    isStrokeActive: () => draftRuntime.strokeActiveRef.current,
  });

  const editing = useShapeEditing({
    state,
    canvasRef: canvasRefs.canvasRef,
    draftAccess,
    imgRef,
    isSeg,
    lockedByOther: readOnly,
    canvasReady,
  });

  const drawCanvas = useCanvasDrawing({
    state,
    refs: canvasRefs,
    imgRef,
    maskImgRef,
    isSeg,
    lockedByOther: readOnly,
    clsLabelOf,
    classes: dataset?.classes,
    activeItemId: activeItem?.id ?? null,
    itemWidth: activeItem?.width,
    itemHeight: activeItem?.height,
    suppressServerMask,
  });

  const brush = useBrushPainting({
    state,
    draftAccess,
    strokeActiveRef: draftRuntime.strokeActiveRef,
    activeItemId: activeItem?.id ?? null,
    itemWidth: activeItem?.width,
    itemHeight: activeItem?.height,
    imgRef,
    lockedByOther: readOnly,
    canvasReady,
    editing,
    drawCanvas,
    notify,
  });

  const imageListHeight = useWorkbenchImageListHeight(datasetId);
  const navigation = useWorkbenchNavigation({
    state,
    session,
    draftAccess,
    activeItem,
    items,
    currentIdx,
    totalMatched,
    hasItemsPage,
    datasetId,
    clientSessionId,
    isDirty,
    autoSave,
    lockedByOther: navigationLockedByOther,
    draftLockedByOther: lockedByOther,
    canvasReady,
    submitMut,
    reviewMut,
    handleSubmitError,
    saveDraftNow,
    notify,
    qc,
  });
  const {
    switchToItem,
    discardPendingSwitch,
    saveAndSwitch,
    handleStatusFilterChange,
    changePage,
    claimNextAndSelect,
    goPrev,
    goNext,
    verifyAndNext,
    advanceToNextAvailable,
    hasPrevPage,
    hasNextPage,
  } = navigation;

  const pointer = usePointerInteraction({
    state,
    dragRef: canvasRefs.dragRef,
    draftAccess,
    isSeg,
    lockedByOther: readOnly,
    canvasReady,
    editing,
    brush,
    drawCanvas,
    activeItemId: activeItem?.id ?? null,
  });

  useKeyboardShortcuts({
    state,
    classes: dataset?.classes,
    isSeg,
    lockedByOther: readOnly,
    verifyBlocked,
    canvasReady,
    editing,
    commands: { saveDraftNow, goPrev, goNext, claimNextAndSelect, verifyAndNext, actualSize },
  });

  const conflict = useConflictResolution({
    state,
    runtime: draftRuntime,
    session,
    isSeg,
    clientSessionId,
    qc,
    submitMut,
    handleSubmitError,
    notify,
  });

  const { leaveTo, takeoverSameTab, forceTakeover, submitForReview, markNeedsChanges } = useWorkbenchHeaderActions({
    state,
    session,
    draftAccess,
    activeItem,
    datasetId,
    clientSessionId,
    isDirty,
    autoSave,
    lockedByOther: readOnly,
    draftLockedByOther: lockedByOther,
    canReview,
    navigate,
    qc,
    submitMut,
    reviewMut,
    releaseMut,
    handleSubmitError,
    saveDraftNow,
    advanceToNextAvailable,
    notify,
  });

  useEffect(() => {
    if (dataset?.classes && dataset.classes.length > 0) {
      if (!dataset.classes.some((c) => c.id === defaultClass)) {
        setDefaultClass(dataset.classes[0].id);
      }
    }
  }, [dataset, defaultClass, setDefaultClass]);

  useEffect(() => {
    if (labelPicker) {
      const timer = window.setTimeout(() => pickerInputRef.current?.focus(), 16);
      return () => window.clearTimeout(timer);
    }
  }, [labelPicker]);

  useEffect(() => {
    if (classesModalOpen && dataset) {
      const next: Record<number, string> = {};
      dataset.classes.forEach((c) => {
        next[c.id] = c.label || c.name;
      });
      state.setClassEdits(next);
      state.setClassError('');
      state.setNewClassInput('');
    }
    // The modal initialization intentionally reacts to open + dataset identity only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classesModalOpen, dataset]);

  const itemLeases = useMemo(() => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const leases: Record<number, ReturnType<typeof getItemLeaseState>> = {};
    for (const item of items) {
      leases[item.id] = getItemLeaseState(item, me.login, clientSessionId, nowSeconds);
    }
    if (retainedItem) {
      leases[retainedItem.id] = getItemLeaseState(retainedItem, me.login, clientSessionId, nowSeconds);
    }
    return leases;
  }, [clientSessionId, items, me.login, retainedItem]);

  const shapesCount = isSeg ? draft.polygons.length + draft.brush_masks.length : draft.boxes.length;
  const regionKeys = allRegionKeys(draft);
  const allHidden = shapesCount > 0 && regionKeys.length > 0 && regionKeys.every((k) => hiddenKeys.has(k));
  const statusMeta = getStatusMeta(activeItem?.status);
  const selectedBox =
    !isSeg && selectedTarget?.kind === 'box' ? draft.boxes[selectedTarget.idx] : undefined;
  const selectedEditable =
    selectedTarget !== null && !readOnly && !isTargetLocked(selectedTarget, lockedKeys);

  const toggleHideAll = () => {
    if (allHidden) {
      setHiddenKeys(new Set());
    } else {
      setHiddenKeys(new Set(allRegionKeys(draft)));
    }
  };
  const toggleHidden = (key: string) => {
    setHiddenKeys((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const toggleLocked = (key: string) => {
    setLockedKeys((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const selectShapeRow = (target: NonNullable<typeof selectedTarget>) => {
    if (!readOnly) setTool('edit');
    setSelectedTarget(target);
  };
  const openShapePickerFromList = (
    target: NonNullable<typeof selectedTarget>,
    clientX: number,
    clientY: number,
    canEditActions: boolean,
  ) => {
    if (readOnly || isTargetLocked(target, lockedKeys)) return;
    setTool('edit');
    setSelectedTarget(target);
    editing.openPickerForShape(target, clientX, clientY, false, canEditActions);
  };

  const modeHint =
    activeItem?.status === 'approved'
      ? '只读模式：样本已通过，仅可查看标注 · Shift/Alt+拖拽可平移画布'
      : lockedByOther
        ? isSameUserOtherTab
          ? '只读模式：当前图片已在另一标签页编辑，点击上方「在此标签页接管」即可编辑 · Shift/Alt+拖拽可平移画布'
          : `只读模式：当前图片正由 @${lockOwnerDisplay} 编辑，点击上方「领下一张空闲图」继续标注`
        : statusBlocked
          ? isInReview
        ? canReview
          ? '只读模式：样本待审核，标注编辑已禁用 · 使用「通过」或「需修改」完成审核 · Shift/Alt+拖拽可平移画布'
          : '只读模式：样本待审核，标注编辑已禁用 · 审核租约由他人/其他标签页持有或正在校验，暂不可审核 · Shift/Alt+拖拽可平移画布'
        : '只读模式：样本已通过，仅可查看标注 · Shift/Alt+拖拽可平移画布'
      : retainedReadOnly
        ? needsRevalidation
          ? '只读模式：保留样本租约校验失败，正在重新校验，暂不可编辑 · Shift/Alt+拖拽可平移画布'
          : '只读模式：正在校验当前保留样本的编辑租约，或该样本已提交/审核，暂不可编辑 · Shift/Alt+拖拽可平移画布'
        : leaseState === 'released'
          ? leaseInvalid
            ? '只读模式：样本不存在或租约已失效，暂不可编辑或审核 · Shift/Alt+拖拽可平移画布'
            : needsRevalidation
              ? '只读模式：租约校验失败，正在重新校验，暂不可编辑 · Shift/Alt+拖拽可平移画布'
              : '只读模式：当前样本编辑租约已释放，重新选择样本后可继续编辑 · Shift/Alt+拖拽可平移画布'
          : isSeg
        ? tool === 'draw'
          ? '画区域模式：左键逐点描边，点起点或双击/Enter 闭合 · Backspace 退一点 · B 画笔 · E 编辑'
          : tool === 'brush'
            ? `画笔模式：选中未锁定的可见画笔区域时继续绘制，否则新建区域 · 大小 ${brushSize}px ([ / ]) · Shift+E 橡皮 · Shift+1 1:1`
            : tool === 'eraser'
              ? `橡皮模式：仅擦除当前选中的未锁定画笔区域 · 大小 ${brushSize}px ([ / ]) · B 画笔`
              : '编辑模式：拖拽顶点/框体移动；选中多边形边点击插点；Alt+点击顶点删除(≥3)；Shift/Alt+拖拽平移 · W 画区域 · B 画笔'
        : tool === 'draw'
          ? '画框模式：按住拖拽或两次点击画框 · E 切换编辑 · Shift/Alt+拖拽平移 · A/D 切图 · Space 通过'
          : '编辑模式：拖拽框体移动或拖拽 8 个角边点缩放 · 右键/双击改标签 · W 继续画框 · Shift/Alt+拖拽平移';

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
        statusReadOnly={statusBlocked}
        retainedReadOnly={retainedReadOnly}
        releasedReadOnly={leaseState === 'released'}
        needsRevalidation={needsRevalidation}
        canReview={canReview}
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
        onApprove={() => void verifyAndNext()}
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
          verifyBlocked={verifyBlocked}
          tool={tool}
          isDirty={isDirty}
          hasActiveItem={Boolean(activeItem)}
          hasSelection={selectedEditable}
          brushSize={brushSize}
          submitPending={submitMut.isPending}
          reviewPending={reviewMut.isPending}
          showMaskOverlay={showMaskOverlay}
          onPrev={goPrev}
          onNext={goNext}
          onClaimNext={() => void claimNextAndSelect()}
          onSelectDrawTool={() => {
            setTool('draw');
            setHoverTarget(null);
            setHoverHandle(null);
            setHoverVertex(null);
            setHoverEdge(null);
          }}
          onSelectEditTool={() => {
            setTool('edit');
            setTwoClickAnchor(null);
            setDrawingPoly([]);
            setHoverEdge(null);
          }}
          onSelectBrushTool={() => {
            setTool('brush');
            setTwoClickAnchor(null);
            setDrawingPoly([]);
            setHoverTarget(null);
            setHoverHandle(null);
            setHoverVertex(null);
            setHoverEdge(null);
          }}
          onSelectEraserTool={() => {
            setTool('eraser');
            setTwoClickAnchor(null);
            setDrawingPoly([]);
            setHoverTarget(null);
            setHoverHandle(null);
            setHoverVertex(null);
            setHoverEdge(null);
          }}
          onBrushSizeChange={(size) => setBrushSize(Math.max(1, Math.min(100, Math.round(size))))}
          onSave={() => void saveDraftNow()}
          onVerify={() => void verifyAndNext()}
          onDuplicate={() => {
            if (selectedTarget !== null) editing.duplicateShape(selectedTarget);
          }}
          onDelete={() => {
            if (selectedTarget !== null) editing.deleteShape(selectedTarget);
          }}
          onZoomIn={() => setZoom((z) => Math.min(32, Number((z * 1.2).toFixed(2))))}
          onZoomOut={() => setZoom((z) => Math.max(0.25, Number((z / 1.2).toFixed(2))))}
          onActualSize={actualSize}
          onFit={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
          onToggleMask={() => setShowMaskOverlay((v) => !v)}
        />

        <WorkbenchCanvas
          activeItem={activeItem}
          canvasWrapRef={canvasRefs.canvasWrapRef}
          canvasRef={canvasRefs.canvasRef}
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
          onPointerCancel={pointer.handlePointerCancel}
          onPointerLeave={() => {
            setCursorLocal(null);
            setCursorNorm(null);
            setHoverTarget(null);
            setHoverHandle(null);
            setHoverVertex(null);
            setHoverEdge(null);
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
            onAutoSaveChange={(checked) => {
              if (readOnly) return;
              setAutoSave(checked);
            }}
            onOpenClassesModal={() => state.setClassesModalOpen(true)}
            isSeg={isSeg}
            shapesCount={shapesCount}
            allHidden={allHidden}
            draft={draft}
            imgRes={imgRes}
            hiddenKeys={hiddenKeys}
            lockedKeys={lockedKeys}
            selectedTarget={selectedTarget}
            lockedByOther={readOnly}
            clsLabelOf={clsLabelOf}
            onToggleHideAll={toggleHideAll}
            onToggleHidden={toggleHidden}
            onToggleLocked={toggleLocked}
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
            itemLeases={itemLeases}
            hasPrevPage={hasPrevPage}
            hasNextPage={hasNextPage}
            onStatusFilterChange={(next) => void handleStatusFilterChange(next)}
            onSelectItem={(id) => void switchToItem(id)}
            onChangePage={(offset, select) => void changePage(offset, select)}
          />
        </aside>
      </div>

      <WorkbenchModals
        dataset={dataset}
        isSeg={isSeg}
        activeItem={activeItem}
        history={historyQ.data?.history || []}
        lockedByOther={readOnly}
        submitPending={submitMut.isPending}
        updateClassesPending={updateClassesMut.isPending}
        createOrFindClass={async (rawLabel) => {
          if (readOnly) return null;
          return createOrFindClass(rawLabel);
        }}
        updateClasses={async (opts) => {
          if (readOnly) return;
          await updateClassesMut.mutateAsync(opts);
        }}
        rollbackMutate={(ver) => {
          if (!readOnly) rollbackMut.mutate(ver);
        }}
        editing={editing}
        conflict={conflict}
        onHistoryClose={() => state.setHistoryOpen(false)}
        onShortcutsClose={() => state.setShortcutsOpen(false)}
        onClassesModalClose={() => state.setClassesModalOpen(false)}
        draft={draft}
        labelPicker={labelPicker}
        pickerInput={pickerInput}
        onPickerInputChange={state.setPickerInput}
        pickerInputRef={pickerInputRef}
        defaultClass={defaultClass}
        onDefaultClassChange={setDefaultClass}
        historyOpen={historyOpen}
        shortcutsOpen={shortcutsOpen}
        classesModalOpen={classesModalOpen}
        classError={classError}
        newClassInput={newClassInput}
        onNewClassInputChange={state.setNewClassInput}
        classEdits={classEdits}
        setClassEdits={state.setClassEdits}
        conflictModal={conflictModal}
        onConflictModalClose={() => state.setConflictModal(null)}
        pendingSwitchOpen={pendingSwitchId !== null}
        onPendingSwitchClose={() => state.setPendingSwitchId(null)}
        discardPendingSwitch={discardPendingSwitch}
        saveAndSwitch={saveAndSwitch}
        notify={notify}
      />
    </div>
  );
}
