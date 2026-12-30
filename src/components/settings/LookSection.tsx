import { STYLES } from '../../theme/styles';
import { useSettings } from '../../store/settings';
import { useTheme } from '../../theme/runtime';
import { Icon } from '../../ui/Icon';
import { Seg } from '../../ui/Seg';
import { AccentPicker, BasePicker, FontPicker, ModePicker, Option, PaperPicker, TopPicker } from '../look/Pickers';
import { StyleCards } from '../look/StyleCards';

function Stepper({ label, value, text, min, max, step, onChange }: { label: string; value: number; text: string; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const to = (v: number) => onChange(Math.round(Math.min(max, Math.max(min, v)) * 100) / 100);
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" className="tool sm" aria-label={`${label}，减小`} disabled={value <= min} onClick={() => to(value - step)}>
        <Icon name="minus" size="sm" />
      </button>
      <b className="num">{text}</b>
      <button type="button" className="tool sm" aria-label={`${label}，增大`} disabled={value >= max} onClick={() => to(value + step)}>
        <Icon name="plus" size="sm" />
      </button>
    </div>
  );
}

export function LookSection() {
  const { look, readerFontSize, set, setLook, setTune } = useSettings();
  // 刚选的风格可能还在下载，下面的几项按已经换上的那种来
  const style = STYLES[useTheme((s) => s.style)];
  const tuned = Object.values(look.tunes[style.id] ?? {}).some((v) => v !== undefined);
  const lead = look.readLead || 1.8;
  return (
    <>
      <section>
        <h3>风格</h3>
        <StyleCards detail />
      </section>

      <section className="options">
        <div className="line">
          <h3 className="grow">配色与字体</h3>
          {tuned && (
            <button type="button" className="link small" onClick={() => setTune(style.id, null)}>
              恢复「{style.name}」默认外观
            </button>
          )}
        </div>
        <Option label="明暗">
          <ModePicker />
        </Option>
        <Option label="主题色">
          <AccentPicker />
        </Option>
        <Option label="顶栏" hint={style.layout.nav === 'rail' ? '该风格导航栏位于左侧，此项调整左侧导航栏配色。' : undefined}>
          <TopPicker />
        </Option>
        {style.tunes.base && (
          <Option label="底色">
            <BasePicker />
          </Option>
        )}
        <Option label="字体" hint="按当前风格独立保存，切换风格时互不影响。">
          <FontPicker />
        </Option>
      </section>

      <section className="options">
        <h3>论文</h3>
        <Option label="纸色">
          <PaperPicker />
        </Option>
        <Option label="预览">
          <div className="paper-sample">
            <p lang="en">
              <mark>We call our particular attention “Scaled Dot-Product Attention”.</mark> The input consists of queries and keys of dimension <i>d</i>
              <sub>k</sub>.
            </p>
            <p>我们把这种注意力称为“缩放点积注意力”，输入由查询和键组成。</p>
          </div>
        </Option>
        <Option label="页边距">
          <label className="check switch">
            <input type="checkbox" checked={look.crop} onChange={(e) => setLook({ crop: e.target.checked })} />
            自动裁切页边距
            <span className="hint">相同窗口下正文约放大 20%；启用手写批注时将自动恢复页边距。</span>
          </label>
        </Option>
        <Option label="界面联动">
          <label className="check switch">
            <input type="checkbox" checked={look.followPaper ?? style.id === 'classic'} disabled={style.id === 'ink'} onChange={(e) => setLook({ followPaper: e.target.checked })} />
            阅读界面跟随纸张色调
            <span className="hint">选择暖色纸张或深色纸张时，工具栏与侧栏同步适配色调。</span>
          </label>
        </Option>
        <Option label="图片" hint="仅对深色纸张生效。">
          <Seg
            label="深色纸上的图片"
            value={look.figures}
            onChange={(figures) => setLook({ figures })}
            options={[
              { value: 'auto', label: '仅照片保持原色' },
              { value: 'keep', label: '全部图片保持原色' },
              { value: 'invert', label: '全部随页面反色' },
            ]}
          />
        </Option>
        <Option label="划线">
          <Seg
            label="划线的样子"
            value={look.marks}
            onChange={(marks) => setLook({ marks })}
            options={[
              { value: 'auto', label: '跟随风格' },
              { value: 'fill', label: '背景高亮' },
              { value: 'line', label: '下划线' },
            ]}
          />
        </Option>
      </section>

      <section className="options">
        <h3>译文和问答</h3>
        <Option label="字体">
          <Seg
            label="译文字体"
            value={look.readFont}
            onChange={(readFont) => setLook({ readFont })}
            options={[
              { value: 'auto', label: '跟随风格' },
              { value: 'sans', label: '黑体' },
              { value: 'serif', label: '宋体' },
              { value: 'kai', label: '楷体' },
            ]}
          />
        </Option>
        <Option label="字号">
          <Stepper label="译文字号" value={readerFontSize} text={`${readerFontSize} px`} min={12} max={24} step={1} onChange={(v) => set({ readerFontSize: v })} />
        </Option>
        <Option label="行距">
          <div className="line">
            <Stepper label="行距" value={lead} text={look.readLead ? lead.toFixed(2) : '跟随风格'} min={1.4} max={2.4} step={0.1} onChange={(v) => setLook({ readLead: v })} />
            {look.readLead > 0 && (
              <button type="button" className="link small" onClick={() => setLook({ readLead: 0 })}>
                跟随风格
              </button>
            )}
          </div>
        </Option>
        <Option label="预览">
          <p className="prose">维度越高，点积的数值散得越开，softmax 的梯度就越小。所以要除以维度的平方根，把数值拉回来。</p>
        </Option>
      </section>

      <section className="options">
        <h3>界面</h3>
        <Option label="大小">
          <Stepper label="界面大小" value={look.uiScale} text={`${Math.round(look.uiScale * 100)}%`} min={0.85} max={1.4} step={0.05} onChange={(uiScale) => setLook({ uiScale })} />
        </Option>
        <Option label="疏密">
          <Seg
            label="疏密"
            value={look.density}
            onChange={(density) => setLook({ density })}
            options={[
              { value: 'compact', label: '紧凑' },
              { value: 'normal', label: '标准' },
              { value: 'roomy', label: '宽松' },
            ]}
          />
        </Option>
        {style.tunes.corner && (
          <Option label="圆角">
            <Seg
              label="圆角"
              value={look.corner < 0.2 ? 'none' : look.corner < 1 ? 'small' : look.corner > 1 ? 'big' : 'auto'}
              onChange={(v) => setLook({ corner: { none: 0, small: 0.55, auto: 1, big: 1.5 }[v] })}
              options={[
                { value: 'none', label: '直角' },
                { value: 'small', label: '小' },
                { value: 'auto', label: '跟随风格' },
                { value: 'big', label: '大' },
              ]}
            />
          </Option>
        )}
        <Option label="滚动条" hint="分别调整粗细（含最小滑块长度）与未悬停时的显眼程度；Firefox 下仅区分细/标准。">
          <div className="line wrap">
            <Seg
              label="滚动条粗细"
              value={look.scrollbarSize}
              onChange={(scrollbarSize) => setLook({ scrollbarSize })}
              options={[
                { value: 'thin', label: '细' },
                { value: 'normal', label: '标准' },
                { value: 'wide', label: '宽' },
              ]}
            />
            <Seg
              label="滚动条显眼程度"
              value={look.scrollbarTone}
              onChange={(scrollbarTone) => setLook({ scrollbarTone })}
              options={[
                { value: 'soft', label: '柔和' },
                { value: 'normal', label: '清晰' },
                { value: 'strong', label: '醒目' },
              ]}
            />
          </div>
        </Option>
        <Option label="动画">
          <Seg
            label="动画"
            value={look.motion}
            onChange={(motion) => setLook({ motion })}
            options={[
              { value: 'full', label: '完整' },
              { value: 'less', label: '减弱' },
              { value: 'off', label: '关闭' },
            ]}
          />
        </Option>
      </section>
    </>
  );
}
