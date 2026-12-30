import { useRef, useState } from 'react';
import { openSettings } from '../../lib/nav';
import { useTheme } from '../../theme/runtime';
import { Icon } from '../../ui/Icon';
import { Popover } from '../../ui/Popover';
import { AccentPicker, FontPicker, ModePicker, Option, PaperPicker, TopPicker } from '../look/Pickers';
import { StyleCards } from '../look/StyleCards';

/** 外观：换风格、明暗、主题色、顶栏和论文纸，点了马上看到。更多的在设置里。 */
export function LookButton({ align = 'end' }: { align?: 'start' | 'end' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const rail = useTheme((s) => s.layout.nav === 'rail');
  return (
    <>
      <button ref={ref} type="button" className="tool dual" data-tip={rail ? undefined : '外观'} aria-label="外观" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="palette" on={open} />
        <span className="t">外观</span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={ref} side={rail ? 'right' : 'bottom'} align={align} role="dialog" label="外观" className="lookpop">
        <StyleCards />
        <div className="options">
          <Option label="明暗">
            <ModePicker />
          </Option>
          <Option label="主题色">
            <AccentPicker />
          </Option>
          <Option label="顶栏">
            <TopPicker />
          </Option>
          <Option label="字体">
            <FontPicker compact />
          </Option>
          <Option label="论文纸">
            <PaperPicker />
          </Option>
        </div>
        <button
          type="button"
          className="link small"
          onClick={() => {
            setOpen(false);
            openSettings('look');
          }}
        >
          更多：字体、行距、疏密、圆角、滚动条、动画
        </button>
      </Popover>
    </>
  );
}
