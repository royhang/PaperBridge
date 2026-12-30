import { useRef, useState, type CSSProperties } from 'react';
import { db } from '../../db/db';
import { HL_COLORS, inkStrokeLayer, PEN_COLORS, PEN_WIDTHS } from '../../lib/ink';
import { useReader, type InkTool } from '../../store/reader';
import { useTheme } from '../../theme/runtime';
import { confirmAction } from '../../ui/feedback';
import { Icon, type IconName } from '../../ui/Icon';
import { Menu, MenuItem, MenuLine } from '../../ui/Menu';
import { PageBox, ZoomBox } from './PageTools';

const TOOLS: { id: Exclude<InkTool, 'none'>; icon: IconName; label: string }[] = [
  { id: 'highlighter', icon: 'highlight', label: '荧光笔' },
  { id: 'pen', icon: 'pen', label: '手写' },
  { id: 'eraser', icon: 'eraser', label: '橡皮' },
];

/** 当前页、当前看的这一面（原文或译文）上的手写，按先后排 */
async function strokesHere() {
  const { docId, currentPage, viewMode } = useReader.getState();
  if (!docId) return [];
  const rows = await db.inks.where('[docId+pageIndex]').equals([docId, currentPage]).sortBy('createdAt');
  return viewMode === 'dual' ? rows : rows.filter((r) => inkStrokeLayer(r) === viewMode);
}

async function undo() {
  const last = (await strokesHere()).at(-1);
  if (last) await db.inks.delete(last.id);
}

async function clearPage() {
  const rows = await strokesHere();
  if (!rows.length) return;
  const { currentPage } = useReader.getState();
  if (await confirmAction({ title: `清空第 ${currentPage + 1} 页的手写？`, body: `当前页共 ${rows.length} 笔，此操作不可恢复。`, confirm: '清空', danger: true })) {
    await db.inks.bulkDelete(rows.map((r) => r.id));
  }
}

function PenOptions({ tool }: { tool: 'pen' | 'highlighter' }) {
  const { penColor, hlColor, penWidth, setPenColor, setHlColor, setPenWidth } = useReader();
  const [colors, now, pick] = tool === 'pen' ? ([PEN_COLORS, penColor, setPenColor] as const) : ([HL_COLORS, hlColor, setHlColor] as const);
  return (
    <>
      <div className="strip-g strip-colors" role="group" aria-label="颜色">
        {colors.map((c) => (
          <button key={c.hex} type="button" className="swatch" style={{ '--c': c.hex } as CSSProperties} aria-label={c.label} data-tip={c.label} aria-pressed={now === c.hex} onClick={() => pick(c.hex)} />
        ))}
      </div>
      {tool === 'pen' && (
        <div className="strip-g" role="group" aria-label="粗细">
          {PEN_WIDTHS.map((w) => (
            <button key={w.v} type="button" className="tool sm" aria-label={w.label} data-tip={w.label} aria-pressed={penWidth === w.v} onClick={() => setPenWidth(w.v)}>
              <i className="nib" style={{ '--nib': `${w.v * 1.6}px` } as CSSProperties} />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** 竖着放在纸边的工具条：荧光笔、手写、橡皮、框选。有的风格把缩放和页码也放在这里。 */
export function ToolStrip() {
  const always = useTheme((s) => s.layout.tools === 'strip');
  const { inkTool, cropMode, toolsOpen, pencilOnly, setInkTool, toggleCropMode, setPencilOnly, setToolsOpen } = useReader();
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const drawing = inkTool !== 'none';
  if (!always && !toolsOpen && !drawing && !cropMode) return null;
  return (
    <div className="strip" role="toolbar" aria-label="标注" aria-orientation="vertical" data-tip-side="right">
      <div className="strip-g">
        {TOOLS.map((t) => (
          <button key={t.id} type="button" className="tool" aria-label={t.label} data-tip={t.label} aria-pressed={inkTool === t.id} onClick={() => setInkTool(inkTool === t.id ? 'none' : t.id)}>
            <Icon name={t.icon} on={inkTool === t.id} />
          </button>
        ))}
        <button type="button" className="tool" aria-label="框选截图提问" data-tip="框选截图提问（支持论文与右侧栏）" aria-pressed={cropMode} onClick={toggleCropMode}>
          <Icon name="crop" />
        </button>
      </div>
      {(inkTool === 'pen' || inkTool === 'highlighter') && <PenOptions tool={inkTool} />}
      {drawing && (
        <div className="strip-g">
          <button type="button" className="tool" aria-label="撤销最后一笔" data-tip="撤销最后一笔" onClick={() => void undo()}>
            <Icon name="undo" />
          </button>
          <button ref={moreRef} type="button" className="tool" aria-label="手写选项" data-tip="手写选项" aria-haspopup="menu" aria-expanded={more} onClick={() => setMore((v) => !v)}>
            <Icon name="more" />
          </button>
          <Menu open={more} onClose={() => setMore(false)} anchor={moreRef} side="right" align="end" label="手写选项">
            <MenuItem checked={pencilOnly} keep onSelect={() => setPencilOnly(!pencilOnly)}>
              只认手写笔，手掌和手指用来翻页
            </MenuItem>
            <MenuLine />
            <MenuItem icon="trash" danger onSelect={() => void clearPage()}>
              清空本页
            </MenuItem>
          </Menu>
        </div>
      )}
      {always && !drawing && (
        <div className="strip-g strip-num">
          <ZoomBox side="right" />
          <PageBox />
        </div>
      )}
      {!always && (
        <div className="strip-g">
          <button type="button" className="tool" aria-label="收起标注工具" data-tip="收起" onClick={() => setToolsOpen(false)}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}
