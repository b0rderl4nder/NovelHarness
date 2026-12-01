import { changedLines, makeDocumentClient } from './manuscript-core.mjs';
import { notifyBookChanges } from './book-sync.mjs';

const documentTitles = {
  'outline.json': '章节大纲',
  'notes/story-plan.md': '全篇方向',
  'canon.json': '设定索引',
  'setting.md': '创作设定',
};
const fileTitle = (change) => change.title || documentTitles[change.path] || change.path.split('/').at(-1);

export function createRevisionRound(React) {
  const h = React.createElement;
  function Comparison({ change }) {
    const diff = changedLines(change.beforeText ?? '', change.afterText);
    return h(
      'div',
      { className: 'novel-diff novel-round-diff' },
      ...['before', 'after'].map((side) => {
        const previous = side === 'before';
        const lines = diff[side];
        const end = diff[side + 'End'];
        return h(
          'section',
          { key: side },
          h('h3', null, previous ? '本轮修改前' : '本轮修改后'),
          previous && change.beforeText === null
            ? h('p', null, '此前没有这个文档')
            : h(
                'pre',
                null,
                lines
                  .slice(0, diff.start)
                  .map((line) => line + '\n')
                  .join(''),
                h(
                  'span',
                  { className: previous ? 'removed' : 'added' },
                  lines.slice(diff.start, end).join('\n'),
                ),
                end < lines.length ? '\n' + lines.slice(end).join('\n') : '',
              ),
        );
      }),
    );
  }
  return function RevisionRound({ bookId, id, count, initialRecord }) {
    const api = React.useMemo(() => makeDocumentClient(bookId), [bookId]);
    const [open, setOpen] = React.useState(false);
    const [record, setRecord] = React.useState(null);
    const [confirming, setConfirming] = React.useState(false);
    const [waiting, setWaiting] = React.useState(false);
    const [message, setMessage] = React.useState('');
    const [comparison, setComparison] = React.useState(null);
    async function perform(action, path) {
      setWaiting(true);
      setMessage('');
      try {
        if (action === 'revert') {
          setRecord(await api('revision-round', { id, action }));
          setConfirming(false);
          notifyBookChanges(bookId);
        } else if (path) {
          setComparison(await api('revision-round', null, { id, path }));
        } else setRecord(await api('revision-round', null, { id }));
      } catch (error) {
        if (action === 'revert') setConfirming(false);
        const names = (record ?? initialRecord)?.changes
          .filter(({ path }) => error.conflicts?.includes(path))
          .map(fileTitle);
        setMessage(error.message + (names?.length ? ` 涉及 ${names.join('、')}。` : ''));
      } finally {
        setWaiting(false);
      }
    }
    const receipt = record ?? initialRecord;
    const reverted = receipt?.status === 'reverted';
    return h(
      'section',
      { className: 'novel-proposal-tool', 'aria-label': '本轮书稿修改', 'aria-busy': waiting },
      h(
        'button',
        {
          type: 'button',
          'aria-expanded': open,
          onClick: () => {
            setOpen(!open);
            if (!open && !waiting) void perform('view');
          },
        },
        reverted ? '本轮修改已撤回' : `本轮已保存 ${receipt?.changes.length ?? count} 处书稿修改`,
      ),
      open &&
        h(
          React.Fragment,
          null,
          waiting && h('p', { role: 'status' }, '正在处理修改记录…'),
          message && h('p', { role: 'alert' }, message),
          receipt &&
            h(
              React.Fragment,
              null,
              h(
                'ul',
                null,
                ...receipt.changes.map((change) =>
                  h(
                    'li',
                    { key: change.path },
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: waiting,
                        'aria-expanded': comparison?.path === change.path,
                        onClick: () => {
                          if (comparison?.path === change.path) setComparison(null);
                          else void perform('compare', change.path);
                        },
                      },
                      '对比 ' + fileTitle(change),
                    ),
                  ),
                ),
              ),
              comparison && h(Comparison, { change: comparison }),
              !reverted &&
                (confirming
                  ? h(
                      'div',
                      { className: 'novel-ms-actions' },
                      h(
                        'button',
                        { type: 'button', disabled: waiting, onClick: () => void perform('revert') },
                        '确认撤回整轮',
                      ),
                      h(
                        'button',
                        { type: 'button', disabled: waiting, onClick: () => setConfirming(false) },
                        '取消',
                      ),
                    )
                  : h(
                      'button',
                      { type: 'button', disabled: waiting, onClick: () => setConfirming(true) },
                      '撤回本轮书稿修改',
                    )),
            ),
        ),
    );
  };
}
