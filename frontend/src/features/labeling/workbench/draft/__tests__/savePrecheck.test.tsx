// @vitest-environment jsdom
import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BrushMask,
  DatasetInfo,
  DatasetItem,
  MeResponse,
} from '../../../../../api/types';
import type { WorkbenchLease, WorkbenchState } from '../../session';
import { useWorkbenchState } from '../../session';
import { encodeRleRuns } from '../rleCodec';
import { annotationErrorNotice, brushMaskSaveError } from '../saveDraft';
import {
  useAnnotationMutations,
  useAutosave,
  useDraftActions,
  useDraftRuntime,
  useDraftSync,
} from '..';
import type { Autosave, AnnotationMutations, DraftActions, DraftRuntime } from '..';

const ME: MeResponse = {
  authenticated: true,
  public_origin: 'http://127.0.0.1:19426',
  login: 'alice',
  name: 'Alice',
  avatar_url: '',
  role: 'core',
  tier: 'core',
  tier_rank: 2,
  tier_code: 'core',
  tier_label: 'Core',
  is_admin: false,
  permissions: {},
  token_scopes: [],
};

const DATASET: DatasetInfo = {
  id: 'ds1',
  name: 'Precheck seg dataset',
  description: '',
  task_type: 'seg',
  classes: [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }],
  total_items: 1,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
};

const HUGE_WIDTH = 65535;
const HUGE_HEIGHT = 610;
const HUGE_PIXELS = HUGE_WIDTH * HUGE_HEIGHT;
const HUGE_DATA = encodeRleRuns([0, HUGE_PIXELS]);

const OVER_LIMIT_MASKS: BrushMask[] = Array.from({ length: 3 }, (_, i) => ({
  id: `b${i}`,
  cls: 0,
  mask: { format: 'rle', width: HUGE_WIDTH, height: HUGE_HEIGHT, data: HUGE_DATA },
}));

const VALID_MASK: BrushMask = {
  id: 'b1',
  cls: 0,
  mask: { format: 'rle', width: 4, height: 1, data: encodeRleRuns([0, 4]) },
};

function makeItem(id: number, version: number, brushMasks: BrushMask[] = []): DatasetItem {
  return {
    id,
    dataset_id: 'ds1',
    token: `t${id}`,
    image_token: `img${id}`,
    mask_token: '',
    name: `${id}.png`,
    split: 'train',
    width: 100,
    height: 100,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    brush_masks: brushMasks,
    annotation_version: version,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

function makeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function useMockSession(activeItem: DatasetItem | undefined): WorkbenchLease {
  const activeItemRef = useRef<DatasetItem | undefined>(activeItem);
  activeItemRef.current = activeItem;
  const leaseRef = useRef<number | null>(activeItem?.id ?? null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const noop = useCallback(() => {}, []);
  return {
    activeItem,
    retainedItem: undefined,
    isRetainedActive: false,
    activeBuffer: { activeItem, backing: 'page', leaseState: 'leased' },
    backing: 'page',
    leaseState: 'leased',
    retainedLeaseVerifiedId: null,
    retainedReadOnly: false,
    lockedByOther: false,
    lockOwnerDisplay: '',
    isSameUserOtherTab: false,
    lockState: null,
    hasLease: true,
    patchItem: noop,
    clearRetainedSnapshot: noop,
    markIntentionalRelease: noop,
    clearLease: noop,
    markLeaseHeld: noop,
    markLockedByOther: noop,
    clearLockState: noop,
    adoptLease: noop,
    releaseCurrentIfClean: async () => {},
    releaseLeaseForSwitch: noop,
    releaseKeepalive: noop,
    isLeaseHeld: () => leaseRef.current !== null,
    isMounted: () => mountedRef.current,
    getClaimedItemId: () => leaseRef.current,
    isLeaseHeldFor: (itemId: number) => leaseRef.current === itemId,
    isCurrentItem: (itemId: number) => activeItemRef.current?.id === itemId,
    isActiveItem: (itemId: number) => activeItemRef.current?.id === itemId,
    isIntentionallyReleased: () => false,
  } as unknown as WorkbenchLease;
}

interface Handle {
  state: WorkbenchState;
  runtime: DraftRuntime;
  autosave: Autosave;
  mutations: AnnotationMutations;
  draftActions: DraftActions;
}

interface HarnessOptions {
  needsRevalidation?: boolean;
  bindActivationEpoch?: boolean;
}

function Harness({
  item,
  handleRef,
  notify,
  needsRevalidation = false,
  bindActivationEpoch = false,
}: {
  item: DatasetItem;
  handleRef: MutableRefObject<Handle | null>;
  notify: (msg: string) => void;
} & HarnessOptions) {
  const qc = useQueryClient();
  const state = useWorkbenchState(item.id);
  const runtime = useDraftRuntime('sid');
  runtime.syncRenderSnapshot({
    activeItem: item,
    dataset: DATASET,
    draft: state.draft,
    isDirty: state.isDirty,
    autoSave: state.autoSave,
    lockedByOther: false,
    needsRevalidation,
    datasetId: DATASET.id,
  });
  useDraftSync({ state, runtime, activeItem: item, isDirty: state.isDirty });
  const session = useMockSession(item);
  const mutations = useAnnotationMutations({
    state,
    runtime,
    session,
    datasetId: DATASET.id,
    activeItem: item,
    dataset: DATASET,
    draft: state.draft,
    clientSessionId: 'sid',
    isSeg: true,
    qc,
    notify,
    historyOpen: false,
    patchClassesInCache: vi.fn(),
  });
  const autosave = useAutosave({
    state,
    runtime,
    session,
    me: ME,
    qc,
    notify,
  });
  const draftActions = useDraftActions({
    activeItem: item,
    lockedByOther: false,
    needsRevalidation,
    submitMut: mutations.submitMut,
    handleSubmitError: autosave.handleSubmitError,
    draftAccess: runtime.access,
    notify,
    ...(bindActivationEpoch
      ? { getActivationEpoch: () => runtime.activationEpochRef.current }
      : {}),
    isStrokeActive: () => runtime.strokeActiveRef.current,
  });
  handleRef.current = { state, runtime, autosave, mutations, draftActions };
  return null;
}

function renderHarness(item: DatasetItem, options: HarnessOptions = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const notify = vi.fn();
  const handleRef: MutableRefObject<Handle | null> = { current: null };
  const rendered = render(
    <QueryClientProvider client={qc}>
      <Harness
        item={item}
        handleRef={handleRef}
        notify={notify}
        needsRevalidation={options.needsRevalidation}
        bindActivationEpoch={options.bindActivationEpoch}
      />
    </QueryClientProvider>,
  );
  return { notify, handleRef, unmount: () => rendered.unmount() };
}

async function waitForLoaded(
  handleRef: MutableRefObject<Handle | null>,
  id: number,
  version: number,
) {
  await waitFor(() => {
    expect(handleRef.current?.runtime.loadedItemRef.current).toEqual({ id, ver: version });
  });
}

function markDirty(handle: Handle, seq = 1) {
  act(() => {
    handle.state.setIsDirty(true);
    handle.runtime.editSeqRef.current = seq;
    handle.runtime.savedSeqRef.current = 0;
    handle.runtime.ackedSeqRef.current = 0;
  });
}

describe('brush aggregate limit save precheck', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('blocks detached autosave before fetch and surfaces a readable error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1, OVER_LIMIT_MASKS));
    await waitForLoaded(rendered.handleRef, 1, 1);
    await waitFor(() =>
      expect(rendered.handleRef.current?.state.draft.brush_masks).toHaveLength(3),
    );
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let started = true;
    act(() => {
      started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: false });
    });

    expect(started).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.notify).toHaveBeenCalledTimes(1);
    const msg = rendered.notify.mock.calls[0][0] as string;
    expect(msg).toContain('像素过多');
    expect(msg).not.toContain('HTTP');
    const live = rendered.handleRef.current!;
    expect(live.state.isDirty).toBe(true);
    expect(live.runtime.savedSeqRef.current).toBe(0);
    expect(live.runtime.inFlightSaveRef.current).toBeNull();
  });

  it('surfaces a readable notice for backend 400 invalid_annotation autosave responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse(400, {
        ok: false,
        error: 'invalid_annotation: brush_mask[0] mask width 4 does not match item width 100',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1, [VALID_MASK]));
    await waitForLoaded(rendered.handleRef, 1, 1);
    await waitFor(() =>
      expect(rendered.handleRef.current?.state.draft.brush_masks).toHaveLength(1),
    );
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let started = false;
    act(() => {
      started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: false });
    });
    expect(started).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(rendered.notify).toHaveBeenCalledTimes(1));
    const msg = rendered.notify.mock.calls[0][0] as string;
    expect(msg).toContain('画笔掩码宽度与样本宽度不一致');
    expect(msg).not.toContain('后台自动保存失败');
    expect(msg).not.toContain('HTTP 400');
    expect(handle.runtime.savedSeqRef.current).toBe(0);
  });

  it('blocks saveDraftNow before submit/fetch and reports a readable message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1, OVER_LIMIT_MASKS));
    await waitForLoaded(rendered.handleRef, 1, 1);
    await waitFor(() =>
      expect(rendered.handleRef.current?.state.draft.brush_masks).toHaveLength(3),
    );
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let ok = true;
    await act(async () => {
      ok = await handle.draftActions.saveDraftNow(true);
    });

    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.notify).toHaveBeenCalled();
    const msg = rendered.notify.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('像素过多');
    expect(msg).not.toBe('保存失败');
  });

  it('rejects over-limit submit mutations before fetch and handleSubmitError shows the reason', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1, OVER_LIMIT_MASKS));
    await waitForLoaded(rendered.handleRef, 1, 1);
    await waitFor(() =>
      expect(rendered.handleRef.current?.state.draft.brush_masks).toHaveLength(3),
    );
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let caught: unknown;
    await act(async () => {
      try {
        await handle.mutations.submitMut.mutateAsync({
          asDraft: false,
          autoApprove: false,
          keepLock: false,
          seq: 1,
        });
      } catch (err) {
        caught = err;
      }
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('像素过多');

    let handled = false;
    act(() => {
      handled = handle.autosave.handleSubmitError(caught, 'review', 1);
    });
    expect(handled).toBe(true);
    const msg = rendered.notify.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('像素过多');
    expect(msg).not.toBe('提交审核失败');
  });

  it('blocks autosave for a brush mask with an out-of-range class id before fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1, [{ ...VALID_MASK, cls: 300 }]));
    await waitForLoaded(rendered.handleRef, 1, 1);
    await waitFor(() =>
      expect(rendered.handleRef.current?.state.draft.brush_masks).toHaveLength(1),
    );
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let started = true;
    act(() => {
      started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: false });
    });

    expect(started).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.notify).toHaveBeenCalledTimes(1);
    const msg = rendered.notify.mock.calls[0][0] as string;
    expect(msg).toContain('标签 ID 300');
    expect(msg).toContain('超出范围');
  });

  it('translates prefixed backend annotation validation errors in notices', () => {
    const cases: Array<[string, string]> = [
      ['brush_mask[0] mask width out of range (1..65535)', '画笔掩码宽度超出范围（1..65535）'],
      ['polygon[0] class id 300 out of range', '标签 ID 300 超出范围（0..255）'],
      ['brush_mask[0] invalid class id', '标签 ID 无效（需为 0..255 的整数）'],
      ['polygon[0] conf must be in [0,1]', '置信度必须在 0 到 1 之间'],
      ['brush_mask[0] id must match [A-Za-z0-9_-]{1,64}', '区域 ID'],
      ["polygon[0] duplicate region id 'dup'", '区域 ID dup 重复'],
    ];
    for (const [detail, expected] of cases) {
      const notice = annotationErrorNotice({
        status: 400,
        data: { ok: false, error: `invalid_annotation: ${detail}` },
      });
      if (expected.includes('区域 ID')) expect(notice, detail).toContain(expected);
      else expect(notice, detail).toBe(expected);
    }
  });

  it('checks shared polygon/brush region ids when polygons are supplied to brushMaskSaveError', () => {
    const polygons = [
      {
        id: 'shared',
        cls: 0,
        points: [
          [0.1, 0.1],
          [0.9, 0.1],
          [0.9, 0.9],
        ] as Array<[number, number]>,
      },
    ];
    expect(brushMaskSaveError([VALID_MASK])).toBeNull();
    expect(brushMaskSaveError([{ ...VALID_MASK, id: 'shared' }], { polygons })).toContain('重复');
  });

  it('blocks saveDraftNow while lease revalidation is pending', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1), { needsRevalidation: true });
    await waitForLoaded(rendered.handleRef, 1, 1);
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let ok = true;
    await act(async () => {
      ok = await handle.draftActions.saveDraftNow(true);
    });

    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.notify).toHaveBeenCalledWith('租约正在重新校验，请稍后再保存');
    expect(rendered.handleRef.current!.state.isDirty).toBe(true);
    expect(rendered.handleRef.current!.runtime.savedSeqRef.current).toBe(0);
  });

  it('does not report saved when the activation epoch changes while saveDraftNow is in flight', async () => {
    let resolveFetch!: (value: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue(makeResponse(200, { ok: true, version: 2, item: makeItem(1, 2) }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(makeItem(1, 1), { bindActivationEpoch: true });
    await waitForLoaded(rendered.handleRef, 1, 1);
    const handle = rendered.handleRef.current!;
    markDirty(handle);

    let pending!: Promise<boolean>;
    act(() => {
      pending = handle.draftActions.saveDraftNow(true);
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A→B→A (or any activation change) bumps the epoch before the response lands.
    act(() => {
      handle.runtime.activationEpochRef.current += 1;
    });

    let ok: boolean | undefined;
    await act(async () => {
      resolveFetch(makeResponse(200, { ok: true, version: 2, item: makeItem(1, 2) }));
      ok = await pending;
    });

    expect(ok).toBe(false);
    expect(rendered.notify).not.toHaveBeenCalledWith('已保存');
  });
});
