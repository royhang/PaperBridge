import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { useReader } from '../../store/reader';
import { useTabs } from '../../store/tabs';
import { Icon } from '../../ui/Icon';

/** 屏幕最下面放不下整行时，从哪里切：那半行整个留给下一屏。 */
function cutLine(viewer: HTMLElement): number {
  const { top } = viewer.getBoundingClientRect();
  const bottom = top + viewer.clientHeight;
  let cut = bottom;
  for (const page of viewer.querySelectorAll('.page')) {
    const p = page.getBoundingClientRect();
    if (p.bottom < bottom - 200 || p.top > bottom) continue;
    for (const span of page.querySelectorAll('.textLayer span')) {
      const r = span.getBoundingClientRect();
      if (r.height && r.height < 80 && r.top < bottom && r.bottom > bottom + 1) cut = Math.min(cut, r.top - 1);
    }
  }
  return Math.max(viewer.clientHeight * 0.5, cut - top);
}

/** 墨水屏的翻页条：一屏一屏翻，没有滚动动画，也不会把一行字切成两半。 */
export function Pager({ viewer, pages }: { viewer: RefObject<HTMLDivElement | null>; pages: number }) {
  const page = useReader((s) => s.currentPage);
  const mask = useRef<HTMLDivElement>(null);
  const back = useRef<number[]>([]);
  const active = useTabs((s) => s.active.kind === 'doc');

  const cover = useCallback(() => {
    const v = viewer.current;
    const m = mask.current;
    if (!v || !m) return;
    m.style.height = `${Math.max(0, v.clientHeight - cutLine(v))}px`;
    m.style.right = `${Math.max(0, v.offsetWidth - v.clientWidth)}px`;
    m.style.bottom = `${60 + Math.max(0, v.offsetHeight - v.clientHeight)}px`;
  }, [viewer]);

  const turn = useCallback(
    (dir: 1 | -1) => {
      const v = viewer.current;
      if (!v) return;
      if (dir === 1) {
        back.current.push(v.scrollTop);
        v.scrollBy(0, cutLine(v));
      } else {
        v.scrollTo(0, back.current.pop() ?? v.scrollTop - v.clientHeight * 0.92);
      }
    },
    [viewer],
  );

  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      if (mask.current) mask.current.style.height = '0';
      clearTimeout(timer);
      timer = setTimeout(cover, 90);
    };
    later();
    v.addEventListener('scroll', later, { passive: true });
    // 文字层比画面晚一点才有，来了再量一次；窗口尺寸或滚动条粗细变化时也重新量
    const mo = new MutationObserver(later);
    mo.observe(v, { childList: true, subtree: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(later) : null;
    ro?.observe(v);
    return () => {
      clearTimeout(timer);
      mo.disconnect();
      ro?.disconnect();
      v.removeEventListener('scroll', later);
    };
  }, [viewer, cover]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, [role=dialog], [role=menu]') || e.metaKey || e.ctrlKey || e.altKey) return;
      const dir = ['PageDown', 'ArrowRight', ' '].includes(e.key) ? 1 : ['PageUp', 'ArrowLeft'].includes(e.key) ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      turn(e.key === ' ' && e.shiftKey ? -1 : dir);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, turn]);

  return (
    <>
      <div ref={mask} className="pager-mask" aria-hidden="true" />
      <div className="pager">
        <button type="button" onClick={() => turn(-1)}>
          <Icon name="back" />
          上一屏
        </button>
        <span className="num">
          {page + 1} / {pages}
        </span>
        <button type="button" onClick={() => turn(1)}>
          下一屏
          <Icon name="next" />
        </button>
      </div>
    </>
  );
}
