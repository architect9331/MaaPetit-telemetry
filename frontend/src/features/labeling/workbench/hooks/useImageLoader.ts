import { useEffect, useRef } from 'react';
import type { DatasetItem } from '../../../../api/types';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/**
 * Loads the active item's image and optional server-rasterized mask. Depends on the token strings
 * (not the polled item object) so a 6s poll that returns the same item does not recreate/decode
 * the image. Clears the previous image before a new one starts loading so a failed load can never
 * leave the old picture on the canvas. Also keeps the canvas sharply sized on container resize.
 */
export function useImageLoader({
  state,
  refs,
  activeItem,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  activeItem: DatasetItem | undefined;
}) {
  const { canvasRef, canvasWrapRef } = refs;
  const { setImgRes, setImgLoadState, imgReloadKey, setCanvasTick } = state;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const maskImgRef = useRef<HTMLImageElement | null>(null);

  const activeItemIdForImage = activeItem?.id ?? null;
  const activeImageToken = activeItem?.image_token ?? null;
  const activeMaskToken = activeItem?.mask_token ?? null;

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
    const img = new Image();
    img.crossOrigin = 'use-credentials';
    img.onload = () => {
      if (cancelled) return;
      imgRef.current = img;
      setImgRes({ w: img.naturalWidth, h: img.naturalHeight });
      setImgLoadState('ready');
      setCanvasTick((v) => v + 1);
    };
    img.onerror = () => {
      if (cancelled) return;
      imgRef.current = null;
      setImgRes({ w: 0, h: 0 });
      setImgLoadState('error');
      setCanvasTick((v) => v + 1);
    };
    img.src = `/api/datasets/file/${encodeURIComponent(activeImageToken)}`;

    if (activeMaskToken) {
      const mimg = new Image();
      mimg.crossOrigin = 'use-credentials';
      mimg.onload = () => {
        if (cancelled) return;
        maskImgRef.current = mimg;
        setCanvasTick((v) => v + 1);
      };
      mimg.onerror = () => {
        if (cancelled) return;
        maskImgRef.current = null;
        setCanvasTick((v) => v + 1);
      };
      mimg.src = `/api/datasets/file/${encodeURIComponent(activeMaskToken)}`;
    }
    return () => {
      cancelled = true;
    };
  }, [activeImageToken, activeMaskToken, activeItemIdForImage, imgReloadKey, canvasRef, setCanvasTick, setImgLoadState, setImgRes]);

  // Keep canvas sized sharply on container resize
  useEffect(() => {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => setCanvasTick((t) => t + 1));
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [canvasWrapRef, setCanvasTick]);

  return { imgRef, maskImgRef };
}
