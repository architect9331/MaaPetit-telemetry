import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetItemsResponse } from '../../../../../api/client';
import type { DatasetInfo } from '../../../../../api/types';
import { PAGE_SIZE } from '../../dataset';
import { locateItemPage } from '../backendAdapter';

const apiMocks = vi.hoisted(() => ({
  datasetItems: vi.fn(),
}));

vi.mock('../../../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      datasetItems: apiMocks.datasetItems,
    },
  };
});

function makeResponse(overrides: Partial<DatasetItemsResponse> = {}): DatasetItemsResponse {
  return {
    ok: true,
    dataset: {} as DatasetInfo,
    total_all: 0,
    total_matched: 0,
    items: [],
    ...overrides,
  };
}

const locateArgs = {
  datasetId: 'ds1',
  status: 'pending',
  clientSessionId: 'sid',
  targetId: 7,
};

describe('locateItemPage', () => {
  beforeEach(() => {
    apiMocks.datasetItems.mockReset();
  });

  it('uses the single backend locate response without probing', async () => {
    apiMocks.datasetItems.mockResolvedValue(
      makeResponse({
        total_matched: 300,
        locate: {
          item_id: 7,
          found: true,
          index: 130,
          offset: Math.floor(130 / PAGE_SIZE) * PAGE_SIZE,
          page: Math.floor(130 / PAGE_SIZE),
          limit: PAGE_SIZE,
          total_matched: 300,
        },
      }),
    );

    await expect(locateItemPage(locateArgs)).resolves.toEqual({
      found: true,
      offset: Math.floor(130 / PAGE_SIZE) * PAGE_SIZE,
      index: 130,
      totalMatched: 300,
    });
    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
    expect(apiMocks.datasetItems).toHaveBeenCalledWith({
      datasetId: 'ds1',
      status: 'pending',
      offset: 0,
      limit: PAGE_SIZE,
      availableOnly: true,
      clientSessionId: 'sid',
      locateItemId: 7,
    });
  });

  it('derives the page offset from locate.index when backend offset is null', async () => {
    apiMocks.datasetItems.mockResolvedValue(
      makeResponse({
        total_matched: 120,
        locate: {
          item_id: 7,
          found: true,
          index: PAGE_SIZE + 3,
          offset: null,
          page: 1,
          limit: PAGE_SIZE,
          total_matched: 120,
        },
      }),
    );

    await expect(locateItemPage(locateArgs)).resolves.toEqual({
      found: true,
      offset: PAGE_SIZE,
      index: PAGE_SIZE + 3,
      totalMatched: 120,
    });
    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
  });

  it('returns not-found metadata from backend locate.found=false', async () => {
    apiMocks.datasetItems.mockResolvedValue(
      makeResponse({
        total_matched: 5,
        locate: {
          item_id: 7,
          found: false,
          index: null,
          offset: null,
          page: null,
          limit: PAGE_SIZE,
          total_matched: 5,
        },
      }),
    );

    await expect(locateItemPage(locateArgs)).resolves.toEqual({
      found: false,
      offset: null,
      index: null,
      totalMatched: 5,
    });
    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
  });

  it('ignores removed legacy locate aliases and never issues binary-search probes', async () => {
    apiMocks.datasetItems.mockResolvedValue(
      makeResponse({
        total_matched: 40,
        // Deliberately incomplete legacy-style payload; only `locate` is supported now.
        locate_found: true,
        locate_index: 12,
        locate_offset: Math.floor(12 / PAGE_SIZE) * PAGE_SIZE,
        items: [],
      }),
    );

    await expect(locateItemPage(locateArgs)).resolves.toEqual({
      found: false,
      offset: null,
      index: null,
      totalMatched: 40,
    });
    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
  });

  it('falls back to the top-level total_matched when locate omits it', async () => {
    apiMocks.datasetItems.mockResolvedValue(
      makeResponse({
        total_matched: 42,
        locate: {
          item_id: 7,
          found: true,
          index: 0,
          offset: 0,
          page: 0,
          limit: PAGE_SIZE,
        },
      }),
    );

    await expect(locateItemPage(locateArgs)).resolves.toEqual({
      found: true,
      offset: 0,
      index: 0,
      totalMatched: 42,
    });
    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
  });
});
