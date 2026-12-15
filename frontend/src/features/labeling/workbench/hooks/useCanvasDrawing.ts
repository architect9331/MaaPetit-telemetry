import { useCallback, useEffect } from 'react';
import type { RefObject } from 'react';
import { getClassColor, getBoxHandles } from '../../labelHelpers';
import { computeTransform } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/** Canvas render loop: image, optional mask overlay, YOLO boxes, Seg polygons and live previews. */
export function useCanvasDrawing({
  state,
  refs,
  imgRef,
  maskImgRef,
  isSeg,
  lockedByOther,
  clsLabelOf,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  imgRef: RefObject<HTMLImageElement | null>;
  maskImgRef: RefObject<HTMLImageElement | null>;
  isSeg: boolean;
  lockedByOther: boolean;
  clsLabelOf: (id: number) => string;
}) {
  const { canvasRef, dragRef } = refs;
  const {
    zoom,
    pan,
    draft,
    hiddenSet,
    selectedIdx,
    hoverIdx,
    hoverHandle,
    hoverVertex,
    showMaskOverlay,
    tool,
    twoClickAnchor,
    drawingPoly,
    cursorNorm,
    cursorLocal,
    defaultClass,
    labelPicker,
    canvasTick,
  } = state;

  const drawCanvas = useCallback(() => {
    const cvs = canvasRef.current;
    const img = imgRef.current;
    if (!cvs || !img) return;
    const rect = cvs.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (cvs.width !== targetW || cvs.height !== targetH) {
      cvs.width = targetW;
      cvs.height = targetH;
    }
    const ctx = cvs.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);

    // Subtle crisp border around image
    ctx.drawImage(img, tf.ox, tf.oy, tf.drawW, tf.drawH);
    ctx.strokeStyle = 'rgba(128, 134, 148, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(tf.ox, tf.oy, tf.drawW, tf.drawH);

    // Optional server-rasterized mask overlay
    if (showMaskOverlay && maskImgRef.current && isSeg) {
      ctx.save();
      ctx.globalAlpha = 0.35;
      ctx.drawImage(maskImgRef.current, tf.ox, tf.oy, tf.drawW, tf.drawH);
      ctx.restore();
    }

    // Draw YOLO boxes
    draft.boxes.forEach((b, i) => {
      if (hiddenSet.has(i)) return;
      const col = getClassColor(b.cls);
      const bx = tf.ox + (b.cx - b.w / 2) * tf.drawW;
      const by = tf.oy + (b.cy - b.h / 2) * tf.drawH;
      const bw = b.w * tf.drawW;
      const bh = b.h * tf.drawH;
      const isSel = i === selectedIdx;
      const isHover = i === hoverIdx;

      ctx.fillStyle = isSel || isHover ? col.fillActive : col.fill;
      ctx.fillRect(bx, by, bw, bh);

      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = isSel ? 2.5 : isHover ? 2.2 : 1.75;
      ctx.strokeRect(bx, by, bw, bh);

      // Class pill tag
      const labelTxt = b.conf !== undefined ? `${clsLabelOf(b.cls)} ${(b.conf * 100).toFixed(0)}%` : clsLabelOf(b.cls);
      ctx.font = '500 12px "Geist Variable", sans-serif';
      const tw = ctx.measureText(labelTxt).width + 10;
      const tagY = by - 20 >= tf.oy ? by - 20 : by;
      ctx.fillStyle = col.tagBg;
      ctx.fillRect(bx, tagY, tw, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(labelTxt, bx + 5, tagY + 14);

      // LabelImg 8 resize handles when selected or hovered in edit mode
      if (!lockedByOther && (isSel || (isHover && tool === 'edit'))) {
        const handles = getBoxHandles(b, tf);
        const draggingHandle =
          dragRef.current?.kind === 'resize-box' && dragRef.current.idx === i ? dragRef.current.handle : null;
        handles.forEach((h) => {
          const isActiveHandle =
            draggingHandle === h.kind || (hoverHandle?.idx === i && hoverHandle?.kind === h.kind);
          if (isActiveHandle) {
            ctx.fillStyle = col.fillActive;
            ctx.fillRect(h.sx - 9, h.sy - 9, 18, 18);
            ctx.fillStyle = col.stroke;
            ctx.fillRect(h.sx - 6, h.sy - 6, 12, 12);
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.strokeRect(h.sx - 6, h.sy - 6, 12, 12);
          } else {
            ctx.fillStyle = '#FFFFFF';
            ctx.strokeStyle = col.stroke;
            ctx.lineWidth = 1.75;
            ctx.fillRect(h.sx - 4, h.sy - 4, 8, 8);
            ctx.strokeRect(h.sx - 4, h.sy - 4, 8, 8);
          }
        });
      }
    });

    // Draw live creating box (either drag-to-draw or LabelImg 2-click preview)
    const activeDrag = dragRef.current?.kind === 'create-box' ? dragRef.current : null;
    const previewStart = activeDrag?.start ?? twoClickAnchor;
    const previewCur = activeDrag?.cur ?? (twoClickAnchor ? cursorNorm : null);
    if (previewStart && previewCur) {
      const rx = tf.ox + Math.min(previewStart[0], previewCur[0]) * tf.drawW;
      const ry = tf.oy + Math.min(previewStart[1], previewCur[1]) * tf.drawH;
      const rw = Math.abs(previewCur[0] - previewStart[0]) * tf.drawW;
      const rh = Math.abs(previewCur[1] - previewStart[1]) * tf.drawH;
      const col = getClassColor(defaultClass);
      ctx.fillStyle = col.fillActive;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);

      // Live pixel dimensions pill
      const pw = Math.round(Math.abs(previewCur[0] - previewStart[0]) * img.naturalWidth);
      const ph = Math.round(Math.abs(previewCur[1] - previewStart[1]) * img.naturalHeight);
      if (pw > 2 || ph > 2) {
        const dimTxt = `${pw}×${ph}`;
        ctx.font = '500 11px "Geist Mono Variable", monospace';
        const dtw = ctx.measureText(dimTxt).width + 10;
        const dy = Math.max(8, ry - 20);
        ctx.fillStyle = '#181818';
        ctx.fillRect(rx, dy, dtw, 18);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(dimTxt, rx + 5, dy + 13);
      }
    }

    // Draw Seg polygons
    draft.polygons.forEach((poly, i) => {
      if (hiddenSet.has(i) || poly.points.length < 3) return;
      const col = getClassColor(poly.cls);
      const isSel = i === selectedIdx;
      const isHover = i === hoverIdx;

      ctx.beginPath();
      poly.points.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        if (pi === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.closePath();
      ctx.fillStyle = isSel || isHover ? col.fillActive : col.fill;
      ctx.fill();
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = isSel ? 2.5 : isHover ? 2.2 : 1.75;
      ctx.stroke();

      // Label pill at first vertex
      const [fx, fy] = poly.points[0];
      const tagX = tf.ox + fx * tf.drawW;
      const tagY = Math.max(tf.oy, tf.oy + fy * tf.drawH - 22);
      ctx.font = '500 12px "Geist Variable", sans-serif';
      const txt = clsLabelOf(poly.cls);
      const tw = ctx.measureText(txt).width + 10;
      ctx.fillStyle = col.tagBg;
      ctx.fillRect(tagX, tagY, tw, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(txt, tagX + 5, tagY + 14);

      const draggingPtIdx =
        dragRef.current?.kind === 'move-vertex' && dragRef.current.polyIdx === i ? dragRef.current.ptIdx : -1;
      const activePtIdx = draggingPtIdx >= 0 ? draggingPtIdx : hoverVertex?.polyIdx === i ? hoverVertex.ptIdx : -1;

      if (activePtIdx >= 0 && poly.points.length >= 3) {
        const prevIdx = (activePtIdx - 1 + poly.points.length) % poly.points.length;
        const nextIdx = (activePtIdx + 1) % poly.points.length;
        const [apx, apy] = poly.points[activePtIdx];
        const [ppx, ppy] = poly.points[prevIdx];
        const [npx, npy] = poly.points[nextIdx];
        ctx.beginPath();
        ctx.moveTo(tf.ox + ppx * tf.drawW, tf.oy + ppy * tf.drawH);
        ctx.lineTo(tf.ox + apx * tf.drawW, tf.oy + apy * tf.drawH);
        ctx.lineTo(tf.ox + npx * tf.drawW, tf.oy + npy * tf.drawH);
        ctx.strokeStyle = col.stroke;
        ctx.lineWidth = 3.5;
        ctx.stroke();
      }

      if (!lockedByOther && (isSel || isHover || activePtIdx >= 0)) {
        poly.points.forEach(([px, py], pi) => {
          const sx = tf.ox + px * tf.drawW;
          const sy = tf.oy + py * tf.drawH;
          if (pi === activePtIdx) {
            ctx.beginPath();
            ctx.arc(sx, sy, 13, 0, Math.PI * 2);
            ctx.fillStyle = col.fillActive;
            ctx.fill();

            ctx.beginPath();
            ctx.arc(sx, sy, 8, 0, Math.PI * 2);
            ctx.fillStyle = col.stroke;
            ctx.fill();
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2.2;
            ctx.stroke();

            if (draggingPtIdx === pi) {
              const coordTxt = `${Math.round(px * img.naturalWidth)}, ${Math.round(py * img.naturalHeight)}`;
              ctx.font = '500 11px "Geist Mono Variable", monospace';
              const ctw = ctx.measureText(coordTxt).width + 10;
              ctx.fillStyle = '#181818';
              ctx.fillRect(sx + 12, sy - 20, ctw, 18);
              ctx.fillStyle = '#FFFFFF';
              ctx.fillText(coordTxt, sx + 17, sy - 7);
            }
          } else {
            ctx.beginPath();
            ctx.arc(sx, sy, isSel ? 5 : 4, 0, Math.PI * 2);
            ctx.fillStyle = '#FFFFFF';
            ctx.fill();
            ctx.strokeStyle = col.stroke;
            ctx.lineWidth = 1.75;
            ctx.stroke();
          }
        });
      }
    });

    // Draw in-progress Seg polygon + rubber-band segment + start snap indicator
    if (drawingPoly.length > 0) {
      const col = getClassColor(defaultClass);
      ctx.beginPath();
      drawingPoly.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        if (pi === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = 2;
      ctx.stroke();

      if (cursorNorm) {
        const last = drawingPoly[drawingPoly.length - 1];
        ctx.beginPath();
        ctx.moveTo(tf.ox + last[0] * tf.drawW, tf.oy + last[1] * tf.drawH);
        ctx.lineTo(tf.ox + cursorNorm[0] * tf.drawW, tf.oy + cursorNorm[1] * tf.drawH);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = col.stroke;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      drawingPoly.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        const snapClose =
          pi === 0 &&
          drawingPoly.length >= 3 &&
          cursorLocal !== null &&
          Math.hypot(cursorLocal.x - sx, cursorLocal.y - sy) <= 12;
        ctx.beginPath();
        ctx.arc(sx, sy, snapClose ? 7 : 4, 0, Math.PI * 2);
        ctx.fillStyle = snapClose ? '#FFFFFF' : col.stroke;
        ctx.fill();
        if (snapClose) {
          ctx.strokeStyle = col.stroke;
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      });
    }

    // LabelImg full-canvas crosshair guides in Draw mode
    if (!lockedByOther && tool === 'draw' && cursorLocal && !labelPicker && dragRef.current?.kind !== 'pan') {
      ctx.save();
      ctx.strokeStyle = 'rgba(59, 130, 246, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cursorLocal.x, 0);
      ctx.lineTo(cursorLocal.x, rect.height);
      ctx.moveTo(0, cursorLocal.y);
      ctx.lineTo(rect.width, cursorLocal.y);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }, [
    canvasRef,
    clsLabelOf,
    cursorLocal,
    cursorNorm,
    defaultClass,
    draft.boxes,
    draft.polygons,
    dragRef,
    drawingPoly,
    hiddenSet,
    hoverHandle,
    hoverIdx,
    hoverVertex,
    imgRef,
    isSeg,
    labelPicker,
    lockedByOther,
    maskImgRef,
    pan,
    selectedIdx,
    showMaskOverlay,
    tool,
    twoClickAnchor,
    zoom,
  ]);

  useEffect(() => {
    drawCanvas();
  }, [drawCanvas, canvasTick]);

  return drawCanvas;
}
