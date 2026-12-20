const labels = { purge: 'DSH Purge', n: '无限 N 代 · 写作组件', none: '关闭扩展' };
const descriptions = {
  purge: '沿用 Purge 的规则和个人配置。',
  n: '提示可能的拒答和截断。DeepSeek 未指定输出预算时，上限设为 32,768 token。长回复可能增加费用。',
  none: '保留原生助手、书稿和插图工具。',
};
export function createEnginePanel(React) {
  const h = React.createElement;
  return function EnginePanel() {
    const [data, set] = React.useState(null);
    const [error, fail] = React.useState('');
    const [busy, wait] = React.useState(false);
    async function sync(next, signal) {
      wait(true);
      fail('');
      try {
        const res = await fetch(
          '/api/writing-engine',
          next
            ? {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-Novel-Settings': 'writing-engine' },
                body: JSON.stringify({ expected: data.next, next }),
              }
            : { signal, cache: 'no-store' },
        );
        const result = await res.json();
        if (!res.ok || !result.managed) throw Error(result.error || '当前服务不支持切换。');
        set(result);
      } catch (e) {
        if (!signal?.aborted) fail(e instanceof SyntaxError ? '服务未就绪，请重试。' : e.message);
      } finally {
        if (!signal?.aborted) wait(false);
      }
    }
    React.useEffect(() => {
      const controller = new AbortController();
      sync(null, controller.signal);
      return () => controller.abort();
    }, []);
    return h(
      'section',
      { className: 'novel-engine', 'aria-label': '写作插件' },
      h('h2', null, '写作插件'),
      h('p', { role: 'status' }, busy ? '正在处理…' : data ? '当前 · ' + labels[data.active] : ''),
      data &&
        h(
          'fieldset',
          { disabled: busy },
          h('legend', null, '下次服务启动时启用'),
          ...Object.entries(labels).map(([key, label]) =>
            h(
              'label',
              { key },
              h('input', {
                type: 'radio',
                name: 'writing-engine',
                checked: data.next === key,
                disabled: key === 'n' && !!data.problem,
                onChange: () => sync(key),
              }),
              h(
                'span',
                null,
                h('strong', null, label),
                h('small', null, (key === 'n' && data.problem) || descriptions[key]),
              ),
            ),
          ),
        ),
      data &&
        h(
          'p',
          null,
          data.next === data.active
            ? '同一时间只运行一项。切换会保留作品和插件配置。'
            : '已保存选择。重启小说服务后启用，刷新网页不会切换。',
        ),
      data &&
        data.next !== data.active &&
        h('button', { type: 'button', disabled: busy, onClick: () => sync(data.active) }, '取消切换'),
      error &&
        h('p', { role: 'alert' }, error, h('button', { type: 'button', onClick: () => sync() }, '重新读取')),
      h(
        'details',
        null,
        h('summary', null, '组件来源与范围'),
        h(
          'p',
          null,
          '无限N代（dsh-infinite-gen-n）· Minglink · 3.0.13 · 个人非商业使用。仅加载回复检查和输出预算模块，不加载工具、自动更新或宿主补丁。',
        ),
        h(
          'a',
          { href: 'https://github.com/Minglink/dsh-infinite-gen-n', target: '_blank', rel: 'noreferrer' },
          '原项目与许可',
        ),
        ' · ',
        h('a', { href: 'https://openorigin.link/', target: '_blank', rel: 'noreferrer' }, 'AI技术交流论坛'),
      ),
    );
  };
}

export function reviewLastReply(entries, classify) {
  let end;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { type, data } = entries[i].event;
    if (type === 'turn/start') break;
    if (type === 'turn/end') {
      if (data.reason?.kind !== 'completed') break;
      end = data.turn;
    }
    if (type !== 'assistant/message' || end === undefined || data.turn !== end) continue;
    const text = data.message?.content
      ?.filter?.((p) => p.type === 'text')
      .map((p) => p.text)
      .join('')
      ?.trim();
    if (!text) return '';
    if (classify(text).verdict !== 'pass') return '这条回复可能没有满足要求，请核对内容。';
    if (text.length > 80 && /[，、：,（“]$/.test(text)) return '回复可能在句中中断。';
    break;
  }
  return '';
}

export function createReview(React, ctx) {
  return function Review({ id }) {
    const [notice, update] = React.useState('');
    React.useEffect(() => {
      update('');
      const events = ctx.sessions.binding(id)?.session?.eventSource;
      if (!events) return;
      let disposed = false,
        unsubscribe;
      import('/api/writing-engine/review.mjs')
        .then(({ classify }) => {
          if (disposed) return;
          let previous;
          const check = () => {
            const entries = events.getSnapshot().entries ?? [];
            const last = entries.at(-1);
            if (previous === last) return;
            previous = last;
            update(reviewLastReply(entries, classify));
          };
          unsubscribe = events.subscribe(check);
          check();
        })
        .catch(() => {
          if (!disposed) update('回复检查暂不可用');
        });
      return () => {
        disposed = true;
        unsubscribe?.();
      };
    }, [id]);
    return notice
      ? React.createElement('small', { role: 'status', className: 'novel-review-notice' }, notice)
      : null;
  };
}
