import { icon } from './ui-icons.mjs';
import { useDisclosure } from './workspace-navigation.mjs';
import { makeWorkspaceClient } from './workspace.mjs';
import { assertBookSaved } from './draft-cache.mjs';
import { collectReadingEdition, renderReadingEdition } from './reading-edition.mjs';
export function createReadingExport(React) {
  const h = React.createElement;
  return function ReadingExport({ api, hasLocalDraft }) {
    const [format, setFormat] = React.useState('txt'),
      [running, setRunning] = React.useState(false),
      [message, setMessage] = React.useState('');
    const [expanded, setExpanded] = React.useState(false);
    const menu = useDisclosure(React, expanded, () => {
      setExpanded(false);
    });
    const controller = React.useRef(null);
    const localDraft = React.useRef(hasLocalDraft);
    localDraft.current = hasLocalDraft;
    const client = React.useMemo(() => makeWorkspaceClient(), []);
    React.useEffect(
      () => () => {
        controller.current?.abort();
      },
      [api],
    );
    async function download() {
      if (controller.current) return;
      const abort = new AbortController();
      controller.current = abort;
      setRunning(true);
      setMessage('正在读取正式正文…');
      try {
        await assertBookSaved(api.bookId);
        abort.signal.throwIfAborted();
        const edition = await collectReadingEdition(api, client.readFile, {
          snapshot: client.readEditionSnapshot,
          includeImages: format !== 'txt',
          signal: abort.signal,
          onProgress: (p) =>
            setMessage((p.phase === 'read' ? '读取' : '校验') + ' ' + p.done + '/' + p.total),
        });
        const output = renderReadingEdition(edition, format);
        await assertBookSaved(api.bookId);
        abort.signal.throwIfAborted();
        if (localDraft.current) throw new Error('导出期间产生了未保存修改，未下载旧稿；请保存后重试。');
        const url = URL.createObjectURL(new Blob([output.text], { type: output.type })),
          a = document.createElement('a');
        a.href = url;
        a.download = output.filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setMessage(
          '已导出 ' +
            edition.chapters.length +
            ' 章' +
            (edition.skipped ? '，跳过 ' + edition.skipped + ' 个空章' : '') +
            '。',
        );
      } catch (error) {
        if (!abort.signal.aborted) setMessage(error.message);
      } finally {
        if (controller.current === abort) controller.current = null;
        if (!abort.signal.aborted) setRunning(false);
      }
    }
    return h(
      'details',
      { className: 'novel-reading-export', open: expanded },
      h(
        'summary',
        {
          ref: menu.trigger,
          onClick: (e) => {
            e.preventDefault();
            setExpanded((v) => !v);
          },
          'aria-label': '导出成稿',
          title: '导出成稿',
        },
        icon(React, 'download'),
        h('span', null, '导出成稿'),
      ),
      h(
        'section',
        { ref: menu.surface, className: 'novel-export-panel', 'aria-label': '导出设置' },
        h('strong', null, '导出成稿'),
        h(
          'div',
          { className: 'novel-reading-export-options' },
          h(
            'label',
            null,
            '格式',
            h(
              'select',
              {
                'aria-label': '成稿格式',
                value: format,
                disabled: running,
                onChange: (e) => setFormat(e.target.value),
              },
              h('option', { value: 'txt' }, 'TXT'),
              h('option', { value: 'markdown' }, 'Markdown'),
              h('option', { value: 'html' }, 'HTML 阅读版'),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              'data-variant': 'primary',
              disabled: running || hasLocalDraft,
              onClick: download,
            },
            running ? '正在导出…' : '下载成稿',
          ),
          running
            ? h(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    controller.current?.abort();
                    setRunning(false);
                    setMessage('已取消，未下载文件。');
                  },
                },
                '取消导出',
              )
            : null,
        ),
        h(
          'p',
          null,
          hasLocalDraft
            ? '先保存当前本机修改，避免成稿遗漏它们。'
            : format === 'txt'
              ? '按目录导出纯文字正文。含插图请选 Markdown 或 HTML。'
              : '按目录导出正文和插图。完整备份请到书库下载。',
        ),
        message ? h('p', { role: 'status', 'aria-live': 'polite' }, message) : null,
      ),
    );
  };
}
