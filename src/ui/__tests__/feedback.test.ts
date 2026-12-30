import { expect, it, vi } from 'vitest';
import { askText, confirmAction, toast, useFeedback } from '../feedback';

it('又来一个确认框时，前一个算取消，不会一直等下去', async () => {
  const first = confirmAction({ title: '一', confirm: '好' });
  const second = askText({ title: '二', label: '名字', confirm: '好' });
  await expect(first).resolves.toBe(false);
  const { ask } = useFeedback.getState();
  expect(ask?.title).toBe('二');
  ask!.done('填的字');
  await expect(second).resolves.toBe('填的字');
});

it('toast 支持带 action 按钮并在清空时移除', () => {
  const onClick = vi.fn();
  toast('已添加高亮', 'highlight', { label: '撤销', onClick });
  const cur = useFeedback.getState().toast;
  expect(cur?.text).toBe('已添加高亮');
  expect(cur?.action?.label).toBe('撤销');
  cur?.action?.onClick();
  expect(onClick).toHaveBeenCalledTimes(1);
  useFeedback.setState({ toast: null });
  expect(useFeedback.getState().toast).toBeNull();
});
