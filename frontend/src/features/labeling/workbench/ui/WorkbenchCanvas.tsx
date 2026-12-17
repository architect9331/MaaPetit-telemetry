import type React from 'react';
import type { RefObject } from 'react';
import type { DatasetItem, YoloBox } from '../../../../api/types';
import type { ImgLoadState } from '../types';

export function WorkbenchCanvas({
  activeItem,
  canvasWrapRef,
  canvasRef,
  canvasReady,
  canvasCursor,
  imgLoadState,
  imgRes,
  zoom,
  cursorNorm,
  selectedBox,
  isSeg,
  drawingPoly,
  modeHint,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  onDoubleClick,
  onContextMenu,
  onRetryImage,
  onFinishPolygon,
  onCancelPolygon,
  onResetZoom,
}: {
  activeItem: DatasetItem | undefined;
  canvasWrapRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  canvasReady: boolean;
  canvasCursor: string;
  imgLoadState: ImgLoadState;
  imgRes: { w: number; h: number };
  zoom: number;
  cursorNorm: [number, number] | null;
  selectedBox: YoloBox | undefined;
  isSeg: boolean;
  drawingPoly: Array<[number, number]>;
  modeHint: string;
  onPointerDown: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerLeave: () => void;
  onDoubleClick: (e: React.MouseEvent<HTMLCanvasElement>) => void;
  onContextMenu: (e: React.MouseEvent<HTMLCanvasElement>) => void;
  onRetryImage: () => void;
  onFinishPolygon: () => void;
  onCancelPolygon: () => void;
  onResetZoom: () => void;
}) {
  return (
    <div className="flex-1 min-w-0 flex flex-col bg-[var(--canvas-bg)]">
      <div ref={canvasWrapRef} className="flex-1 min-h-0 relative">
        {activeItem ? (
          <>
            <canvas
              ref={canvasRef}
              role="application"
              aria-label={isSeg ? '语义分割标注画布：绘制与编辑多边形、画笔区域' : '目标框标注画布：绘制与编辑目标框'}
              tabIndex={activeItem ? 0 : -1}
              className="w-full h-full block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
              style={{ cursor: canvasReady ? canvasCursor : 'default' }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              onPointerLeave={onPointerLeave}
              onDoubleClick={onDoubleClick}
              onContextMenu={onContextMenu}
            />
            {imgLoadState === 'loading' && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-[14px] text-[var(--ink-muted)]">
                图片加载中…
              </div>
            )}
            {imgLoadState === 'error' && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[var(--canvas-bg)] text-[14px] text-[var(--danger-text)]">
                <span>图片加载失败，无法标注，请切换样本或重试</span>
                <button type="button" className="mp-btn h-8 px-3" onClick={onRetryImage}>
                  重试加载
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="h-full flex items-center justify-center text-[14px] text-[var(--ink-muted)]">
            当前筛选下暂无图片
          </div>
        )}

        {/* Floating Seg Polygon Quick Actions */}
        {isSeg && drawingPoly.length >= 3 && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 px-3 py-1.5 rounded-[8px] bg-[var(--surface)] border border-[var(--border)]">
            <span className="text-[12px] text-[var(--text-2)]">已点 {drawingPoly.length} 个顶点</span>
            <button type="button" className="mp-btn mp-btn-primary h-7 px-3 text-[12px]" onClick={onFinishPolygon}>
              完成闭合 (Enter)
            </button>
            <button type="button" className="mp-btn h-7 px-2.5 text-[12px]" onClick={onCancelPolygon}>
              取消
            </button>
          </div>
        )}
      </div>

      {/* Bottom Micro Status Bar */}
      <div className="h-8 shrink-0 px-4 border-t border-[var(--border)] bg-[var(--bg-deep)] flex items-center justify-between gap-4 text-[12px] text-[var(--text-2)]">
        <span className="truncate">{modeHint}</span>
        <div className="flex items-center gap-4 shrink-0 mono num">
          {imgRes.w > 0 && (
            <span>
              {imgRes.w}×{imgRes.h}
            </span>
          )}
          {cursorNorm && imgRes.w > 0 && (
            <span>
              X {Math.round(cursorNorm[0] * imgRes.w)}, Y {Math.round(cursorNorm[1] * imgRes.h)}
            </span>
          )}
          {selectedBox && imgRes.w > 0 && (
            <span className="text-[var(--accent-text)] font-medium">
              选框 {Math.round(selectedBox.w * imgRes.w)}×{Math.round(selectedBox.h * imgRes.h)}
            </span>
          )}
          <button
            type="button"
            className="hover:text-[var(--text)] cursor-pointer"
            title="点击重置为适应屏幕 (F)"
            onClick={onResetZoom}
          >
            {Math.round(zoom * 100)}%
          </button>
        </div>
      </div>
    </div>
  );
}
