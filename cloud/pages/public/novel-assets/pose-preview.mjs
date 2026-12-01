import { queuePoseScreenshot } from './pose-attachment.mjs';

const views = [
  ['three-quarter', '斜侧'],
  ['front', '正面'],
  ['side', '侧面'],
  ['back', '背面'],
];

function downloadScreenshot(blob, name) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download =
    (name
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .trim()
      .slice(0, 70) || '姿势') + '.png';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createPoseCard(React) {
  const h = React.createElement;

  function PoseViewer({ pose, ctx, sessionId, bookId, close }) {
    const title = React.useId();
    const help = React.useId();
    const dialog = React.useRef(null);
    const canvas = React.useRef(null);
    const renderer = React.useRef(null);
    const captureOwner = React.useRef(null);
    const [ready, setReady] = React.useState(false);
    const [view, setView] = React.useState('three-quarter');
    const [skeleton, setSkeleton] = React.useState(false);
    const [status, setStatus] = React.useState('');
    const [working, setWorking] = React.useState(false);
    React.useLayoutEffect(() => {
      dialog.current.showModal();
    }, []);
    React.useEffect(() => {
      let active = true;
      import('./pose-renderer.mjs')
        .then(({ createPoseRenderer }) => {
          if (!active) return;
          renderer.current = createPoseRenderer(canvas.current, { pose, onChange: () => setView(null) });
          setReady(true);
        })
        .catch(() => {
          if (active) setStatus('暂时无法加载 3D 预览。关闭后可以重新打开。');
        });
      return () => {
        active = false;
        captureOwner.current?.abort();
        renderer.current?.dispose();
        renderer.current = null;
      };
    }, []);

    function selectView(next) {
      renderer.current?.setView(next);
      setView(next);
    }

    async function screenshot(attach) {
      if (!renderer.current || working) return;
      const owner = new AbortController();
      captureOwner.current = owner;
      setWorking(true);
      setStatus('正在截取当前视角…');
      try {
        const png = await renderer.current.capture({ width: 1440, height: 1440 });
        owner.signal.throwIfAborted();
        if (attach) {
          await queuePoseScreenshot(ctx, { sessionId, bookId, blob: png, signal: owner.signal });
          close();
        } else {
          downloadScreenshot(png, pose.label);
          setStatus('已保存当前视角的 PNG。');
        }
      } catch (error) {
        if (!owner.signal.aborted) setStatus(error.message || '截图失败，请再试一次。');
      } finally {
        if (!owner.signal.aborted) setWorking(false);
        if (captureOwner.current === owner) captureOwner.current = null;
      }
    }

    return h(
      'dialog',
      {
        className: 'novel-pose-dialog novel-gallery-panel',
        ref: dialog,
        'aria-labelledby': title,
        'aria-describedby': help,
        onCancel(event) {
          event.preventDefault();
          if (!working) close();
        },
        onClick(event) {
          if (event.target === dialog.current && !working) close();
        },
      },
      h(
        'div',
        { className: 'novel-pose-dialog-body' },
        h(
          'header',
          null,
          h('h2', { id: title }, pose.label || '姿势预览'),
          h(
            'button',
            { type: 'button', disabled: working, onClick: close, 'aria-label': '关闭姿势预览' },
            '×',
          ),
        ),
        h(
          'div',
          { className: 'novel-pose-stage' },
          h('canvas', {
            ref: canvas,
            role: 'img',
            tabIndex: 0,
            'aria-label': pose.description || '可旋转的人体姿势',
          }),
          !ready && !status ? h('p', { role: 'status' }, '正在加载预览…') : null,
        ),
        h(
          'nav',
          { 'aria-label': '姿势视角' },
          ...views.map(([key, label]) =>
            h(
              'button',
              {
                key,
                type: 'button',
                disabled: !ready || working,
                'aria-pressed': key === view,
                onClick: () => selectView(key),
              },
              label,
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !ready || working,
              'aria-pressed': skeleton,
              onClick: () => {
                renderer.current.setSkeleton(!skeleton);
                setSkeleton(!skeleton);
              },
            },
            '骨架',
          ),
        ),
        h('p', { id: help, className: 'novel-pose-help' }, '拖动旋转，滚轮或双指缩放。也可用方向键与 +、−。'),
        h(
          'footer',
          null,
          h(
            'button',
            { type: 'button', disabled: !ready || working, onClick: () => screenshot(false) },
            '下载截图',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !ready || !sessionId || working,
              className: 'novel-gallery-primary',
              onClick: () => screenshot(true),
            },
            '截图加入对话',
          ),
          h('span', { role: 'status' }, status),
        ),
      ),
    );
  }

  return function PoseCard({ pose, ctx, sessionId, bookId }) {
    const [open, setOpen] = React.useState(false);
    return h(
      'section',
      { className: 'novel-proposal-tool novel-pose-card', 'aria-label': '助手摆好的姿势' },
      h(
        'div',
        null,
        h('strong', null, pose.label || '角色姿势'),
        pose.description ? h('p', null, pose.description) : null,
      ),
      h('button', { type: 'button', onClick: () => setOpen(true) }, '查看 3D 姿势'),
      open ? h(PoseViewer, { pose, ctx, sessionId, bookId, close: () => setOpen(false) }) : null,
    );
  };
}
