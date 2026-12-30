import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY, clampConcurrency, useSettings } from '../../store/settings';
import { isLLM } from './kinds';

export function TranslateSection() {
  const s = useSettings();
  return (
    <>
      <section className="form">
        <h3>默认服务</h3>
        <div className="cols">
          <label className="field">
            <span>翻译</span>
            <select className="select" value={s.translateProviderId ?? ''} onChange={(e) => s.set({ translateProviderId: e.target.value || null })}>
              <option value="">未选择</option>
              {s.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>解释与问答</span>
            <select className="select" value={s.chatProviderId ?? ''} onChange={(e) => s.set({ chatProviderId: e.target.value || null })}>
              <option value="">未选择</option>
              {s.providers
                .filter((p) => isLLM(p.kind))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
      </section>

      <section className="form">
        <h3>翻译</h3>
        <label className="field">
          <span>划词操作</span>
          <select className="select" value={s.selectionAction} onChange={(e) => s.set({ selectionAction: e.target.value as typeof s.selectionAction })}>
            <option value="popup">显示浮动工具栏</option>
            <option value="auto-translate">自动翻译并显示工具栏</option>
            <option value="none">无操作</option>
          </select>
        </label>
        <div className="cols">
          <label className="field">
            <span>全文翻译并发请求数：{s.concurrency}</span>
            <input type="range" min={1} max={MAX_CONCURRENCY} value={clampConcurrency(s.concurrency)} onChange={(e) => s.set({ concurrency: Number(e.target.value) })} />
            <span className="hint">上限为 {MAX_CONCURRENCY}，默认 {DEFAULT_CONCURRENCY}；过高易触发接口限流。</span>
          </label>
          <label className="field">
            <span>单次请求合并段落数：{s.batchSize}</span>
            <input type="range" min={1} max={20} value={s.batchSize} onChange={(e) => s.set({ batchSize: Number(e.target.value) })} />
            <span className="hint">合并越多越节省 Token，小参数模型建议设为 1–4 段。</span>
          </label>
        </div>
        <label className="check switch">
          <input type="checkbox" checked={s.autoTerms !== false} onChange={(e) => s.set({ autoTerms: e.target.checked })} />
          全文翻译前自动提取术语
          <span className="hint">先由大模型通读前两页提取核心术语，保持全文译名一致，后续可在「术语」面板调整。</span>
        </label>
      </section>

      <section className="form">
        <h3>问答</h3>
        <label className="field">
          <span>问答模式</span>
          <select className="select" value={s.chatMode ?? 'extended'} onChange={(e) => s.set({ chatMode: e.target.value as typeof s.chatMode })}>
            <option value="extended">原文 + 领域拓展（依据原文并补充背景知识）</option>
            <option value="strict">严格仅依据原文</option>
          </select>
        </label>
        <label className="field">
          <span>正文上下文策略</span>
          <select className="select" value={s.chatContextMode ?? 'full'} onChange={(e) => s.set({ chatContextMode: e.target.value as typeof s.chatContextMode })}>
            <option value="full">附带全文（默认，支持前缀缓存推荐，超长时自动检索）</option>
            <option value="smart">智能检索相关页面（节省 Token）</option>
            <option value="none">仅引用与对话上下文</option>
          </select>
          <span className="hint">「附带全文」保持前缀稳定并分段压缩历史，支持前缀缓存的 API 命中率更高；超长时自动回退至智能检索。</span>
        </label>
        <label className="field">
          <span>长对话记忆压缩</span>
          <select className="select" value={s.chatCompactionMode ?? 'llm'} onChange={(e) => s.set({ chatCompactionMode: e.target.value as typeof s.chatCompactionMode })}>
            <option value="llm">智能摘要（默认，后台调用模型提炼）</option>
            <option value="instant">本地极速压缩（零额外模型调用）</option>
          </select>
          <span className="hint">仅影响发送给模型的上下文，完整对话记录始终保留。</span>
        </label>
      </section>
    </>
  );
}
