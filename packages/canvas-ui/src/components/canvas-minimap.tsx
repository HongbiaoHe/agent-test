"use client";

import { MiniMap, Panel } from "@xyflow/react";
import { Map as MapIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "@agent-test/ui/utils";

import { useCanvasT } from "../i18n/use-canvas-t";
import { CANVAS_ISLAND_CLASS, CanvasIslandButton } from "./canvas-island";

/**
 * 左下角的小地图开关：点一下在按钮上方展开 react-flow 的 <MiniMap>（可拖动、可滚轮缩放来导航），再点收起。
 * 配色走设计系统 token（见 canvas.css 的 .canvas-minimap），亮 / 暗两种主题都成立。
 *
 * 必须渲染在 <ReactFlow> 内部：Panel / MiniMap 依赖它的 provider。
 */
export function CanvasMinimap() {
  const t = useCanvasT();
  const [open, setOpen] = useState(false);

  return (
    <>
      {open && <MiniMap className="canvas-minimap" position="bottom-left" pannable zoomable ariaLabel={t.zoom.minimap} />}
      <Panel position="bottom-left" className={cn("!mb-3 !ml-3", CANVAS_ISLAND_CLASS)}>
        <CanvasIslandButton
          icon={<MapIcon className="size-4" />}
          label={t.zoom.minimap}
          tooltipSide="top"
          pressed={open}
          onClick={() => setOpen((v) => !v)}
        />
      </Panel>
    </>
  );
}
