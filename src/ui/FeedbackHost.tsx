import { useEffect, useRef, useState } from 'react';
import { Dialog } from './Dialog';
import { useFeedback, type Ask } from './feedback';
import { Icon } from './Icon';
import { usePresence } from './usePresence';

/** 整个应用放一个，feedback.ts 里的确认框、填字框和提示条都靠它显示。 */
export function FeedbackHost() {
  return (
    <>
      <AskDialog />
      <ToastBar />
    </>
  );
}

function AskDialog() {
  const ask = useFeedback((s) => s.ask);
  const [text, setText] = useState('');
  const [textFor, setTextFor] = useState<Ask | null>(null);
  if (ask && textFor !== ask) {
    setTextFor(ask);
    setText(ask.input?.value ?? '');
  }
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ask?.input) input.current?.select();
  }, [ask]);

  const finish = (value: string | null) => {
    ask?.done(value);
    useFeedback.setState({ ask: null });
  };
  const blank = !!ask?.input && !text.trim();
  const ok = () => !blank && finish(ask?.input ? text.trim() : '');

  return (
    <Dialog
      open={!!ask}
      onClose={() => finish(null)}
      title={ask?.title}
      size="sm"
      footer={
        <>
          <button type="button" className="btn" onClick={() => finish(null)}>
            取消
          </button>
          <button type="button" className={`btn primary${ask?.danger ? ' danger' : ''}`} data-autofocus={ask?.input ? undefined : ''} disabled={blank} onClick={ok}>
            {ask?.confirm}
          </button>
        </>
      }
    >
      {ask?.body && <p className="ask-text">{ask.body}</p>}
      {ask?.input && (
        <label className="field">
          <span>{ask.input.label}</span>
          <input
            ref={input}
            className="input"
            data-autofocus=""
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              // 弹窗一关，焦点就回到打开它的按钮上；不拦住的话，这一下回车会接着把那个按钮点一遍
              e.preventDefault();
              ok();
            }}
          />
        </label>
      )}
    </Dialog>
  );
}

function ToastBar() {
  const now = useFeedback((s) => s.toast);
  const [last, setLast] = useState(now);
  if (now && now !== last) setLast(now);
  const { mounted, state } = usePresence(!!now);
  if (!mounted || !last) return null;
  return (
    <div className="toast" role="status" data-state={state} data-has-action={last.action ? 'true' : undefined}>
      <Icon name={last.icon} />
      <span>{last.text}</span>
      {last.action && (
        <button
          type="button"
          className="toast-act"
          onClick={() => {
            last.action!.onClick();
            useFeedback.setState({ toast: null });
          }}
        >
          {last.action.label}
        </button>
      )}
    </div>
  );
}
