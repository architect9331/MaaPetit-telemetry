import { useEffect, useEffectEvent, useRef } from 'react';
import type { RefObject } from 'react';
import type { DatasetItem } from '../../../../api/types';
import type { WorkbenchState } from '../session/useWorkbenchState';

function loadImage(token: string, priority: 'low' | 'high') {
  const image = new Image();
  image.crossOrigin = 'use-credentials';
  image.fetchPriority = priority;
  image.src = `/api/datasets/file/${encodeURIComponent(token)}`;
  // A speculative failure stays silent until a foreground retry fails.
  const ready = image.decode().then(
    () => image,
    () => null,
  );
  return { token, image, ready };
}

type ImageLoad = ReturnType<typeof loadImage>;

function discard(load?: ImageLoad) {
  load?.image.removeAttribute('src');
}

/**
 * Loads the active item's image and optional server-rasterized mask. Depends on token strings
 * (not the polled item object) so 6s polls don't re-decode the image. Clears the previous image
 * before starting a new load so a failed load never leaves a stale picture on the canvas.
 */
export function useImageLoader({
  state,
  canvasRef,
  canvasWrapRef,
  datasetId,
  activeItem,
  nextItem,
}: {
  state: Pick<WorkbenchState, 'statusFilter' | 'listScope' | 'setImgRes' | 'setImgLoadState' | 'imgReloadKey' | 'setCanvasTick'>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  canvasWrapRef: RefObject<HTMLDivElement | null>;
  datasetId: string;
  activeItem: DatasetItem | undefined;
  nextItem: DatasetItem | undefined;
}) {
  const { setImgRes, setImgLoadState, imgReloadKey, setCanvasTick } = state;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const maskImgRef = useRef<HTMLImageElement | null>(null);

  const pending = useRef<{ image: ImageLoad; mask?: ImageLoad } | null>(null);
  const nextImageToken = nextItem?.image_token || undefined;
  const nextMaskToken = nextItem?.mask_token || undefined;

  const activeItemIdForImage = activeItem?.id ?? null;
  const activeImageToken = activeItem?.image_token ?? null;
  const activeMaskToken = activeItem?.mask_token ?? null;

  // A filtered list can drop the approved row before claim-next returns.
  // Keep the candidate through that gap, but never across a change of scope.
  useEffect(() => () => {
    discard(pending.current?.image);
    discard(pending.current?.mask);
    pending.current = null;
  }, [datasetId, state.statusFilter, state.listScope]);

  const preloadNext = useEffectEvent(() => {
    if (!imgRef.current || !nextImageToken) return;
    const previous = pending.current;
    if (previous && previous.image.token === nextImageToken && previous.mask?.token === nextMaskToken) return;
    discard(previous?.image);
    discard(previous?.mask);
    pending.current = {
      image: loadImage(nextImageToken, 'low'),
      mask: nextMaskToken ? loadImage(nextMaskToken, 'low') : undefined,
    };
  });

  useEffect(() => {
    imgRef.current = null;
    maskImgRef.current = null;
    const cvs = canvasRef.current;
    if (cvs) {
      const ctx = cvs.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, cvs.width, cvs.height);
    }
    if (activeItemIdForImage === null || !activeImageToken) {
      setImgRes({ w: 0, h: 0 });
      setImgLoadState('idle');
      setCanvasTick((v) => v + 1);
      return;
    }
    setImgRes({ w: 0, h: 0 });
    setImgLoadState('loading');
    setCanvasTick((v) => v + 1);

    let cancelled = false;
    const candidate = pending.current;
    pending.current = null;

    async function activate(token: string, preload?: ImageLoad) {
      if (preload?.token === token) {
        const image = await preload.ready;
        if (image || cancelled) return image;
      } else {
        discard(preload);
      }
      return loadImage(token, 'high').ready;
    }

    void activate(activeImageToken, candidate?.image).then((img) => {
      if (cancelled) return;
      imgRef.current = img;
      if (img) {
        setImgRes({ w: img.naturalWidth, h: img.naturalHeight });
        preloadNext();
      }
      setImgLoadState(img ? 'ready' : 'error');
      setCanvasTick((v) => v + 1);
    });
    if (activeMaskToken) {
      void activate(activeMaskToken, candidate?.mask).then((mask) => {
        if (cancelled || !mask) return;
        maskImgRef.current = mask;
        setCanvasTick((v) => v + 1);
      });
    } else {
      discard(candidate?.mask);
    }
    return () => {
      cancelled = true;
    };
  }, [activeImageToken, activeMaskToken, activeItemIdForImage, imgReloadKey, canvasRef, setCanvasTick, setImgLoadState, setImgRes]);

  // Polling may change the next item without changing the current image.
  useEffect(() => {
    preloadNext();
  }, [datasetId, state.statusFilter, state.listScope, nextImageToken, nextMaskToken]);

  useEffect(() => {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => setCanvasTick((t) => t + 1));
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [canvasWrapRef, setCanvasTick]);

  return { imgRef, maskImgRef };
}
