import { create } from 'zustand';
import type { IconName } from './icons.line';

export interface Ask {
  title: string;
  body?: string;
  confirm: string;
  danger?: boolean;
  /** 有它就带一个输入框，结果是填的内容 */
  input?: { value: string; label: string };
  done: (value: string | null) => void;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  text: string;
  icon: IconName;
  seq: number;
  action?: ToastAction;
}

export const useFeedback = create<{ ask: Ask | null; toast: Toast | null }>()(() => ({ ask: null, toast: null }));

/** 一次只问一件事。又来一个时，前一个算取消，等着它的地方才不会一直等下去 */
function put(ask: Ask) {
  useFeedback.getState().ask?.done(null);
  useFeedback.setState({ ask });
}

/** 确认框，代替浏览器自带的 confirm。 */
export function confirmAction(o: { title: string; body?: string; confirm: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => put({ ...o, done: (v) => resolve(v !== null) }));
}

/** 填一行字，代替浏览器自带的 prompt。取消时返回 null。 */
export function askText(o: { title: string; label: string; value?: string; confirm: string }): Promise<string | null> {
  return new Promise((resolve) => put({ title: o.title, confirm: o.confirm, input: { value: o.value ?? '', label: o.label }, done: resolve }));
}

let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

export function toast(text: string, icon: IconName = 'check', action?: ToastAction) {
  clearTimeout(timer);
  useFeedback.setState({ toast: { text, icon, seq: ++seq, action } });
  const ms = action
    ? Math.max(4200, Math.min(7000, 2400 + text.length * 60))
    : Math.min(6000, 1800 + text.length * 60);
  timer = setTimeout(() => useFeedback.setState({ toast: null }), ms);
}
