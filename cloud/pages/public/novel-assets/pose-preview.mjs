import { queuePoseScreenshot } from './pose-attachment.mjs';
import { createPoseAdjustments } from './pose-adjustments.mjs';
import { POSE_FIGURES, POSE_FORMAT, validatePose } from '../../../worker/shared/pose-contract.mjs';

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
  const Adjustments = createPoseAdjustments(React);

  function PoseViewer({ snapshot, ctx, sessionId, bookId, close, onSave }) {
    const title = React.useId();
    const help = React.useId();
    const dialog = React.useRef(null);
    const canvas = React.useRef(null);
    const renderer = React.useRef(null);
    const captureOwner = React.useRef(null);
    const requestOwner = React.useRef(null);
    const [base, setBase] = React.useState(snapshot);
    const [pose, setPose] = React.useState(() => validatePose(snapshot.pose));
    const [latest, setLatest] = React.useState(null);
    const [editing, setEditing] = React.useState(false);
    const [joint, setJoint] = React.useState('head');
    const [figureState, setFigureState] = React.useState('loading');
    const [supportedJoints, setSupportedJoints] = React.useState(null);
    const [view, setView] = React.useState('three-quarter');
    const [skeleton, setSkeleton] = React.useState(false);
    const [status, setStatus] = React.useState('');
    const [working, setWorking] = React.useState(false);
    const [checking, setChecking] = React.useState(false);
    const ready = figureState === 'ready';
    const dirty = JSON.stringify(pose) !== JSON.stringify(validatePose(base.pose));
    const current = !!latest && latest.revision === base.revision;
    React.useLayoutEffect(() => {
      dialog.current.showModal();
    }, []);
    React.useEffect(() => {
      let active = true;
      import('./pose-renderer.mjs')
        .then(({ createPoseRenderer }) => {
          if (!active) return;
          renderer.current = createPoseRenderer(canvas.current, {
            pose,
            onChange: () => setView(null),
            onPickJoint: setJoint,
            onFigureState(state, names) {
              setFigureState(state);
              if (names) {
                setSupportedJoints(names);
                setJoint((name) => (name === 'rootYaw' || names.includes(name) ? name : 'head'));
              }
            },
          });
        })
        .catch(() => {
          if (active) setFigureState('error');
        });
      return () => {
        active = false;
        captureOwner.current?.abort();
        requestOwner.current?.abort();
        renderer.current?.dispose();
        renderer.current = null;
      };
    }, []);
    React.useEffect(() => {
      renderer.current?.setJointSelection(editing ? joint : null);
    }, [ready, editing, joint]);

    function changePose(next) {
      const normalized = validatePose(next);
      setPose(normalized);
      renderer.current?.setPose(normalized);
    }

    async function requestPose(signal, submitted) {
      const response = await fetch('/api/novels/' + bookId + '/pose', {
        method: submitted ? 'PUT' : 'GET',
        credentials: 'same-origin',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        ...(submitted
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ pose: submitted, expected_revision: base.revision }),
            }
          : {}),
      });
      const result = await response.json();
      if (!response.ok) {
        const error = new Error(result.error || '暂时无法同步姿势。');
        error.status = response.status;
        throw error;
      }
      if (
        result.bookId !== bookId ||
        result.format !== POSE_FORMAT ||
        !(result.revision === null || /^[a-f0-9]{64}$/.test(result.revision))
      )
        throw new Error('没有收到有效的本书姿势。');
      return { pose: validatePose(result.pose), revision: result.revision };
    }

    async function readLatest() {
      requestOwner.current?.abort();
      const owner = new AbortController();
      requestOwner.current = owner;
      setChecking(true);
      try {
        const value = await requestPose(owner.signal);
        if (!owner.signal.aborted) setLatest(value);
      } catch (error) {
        if (!owner.signal.aborted) setStatus(error.message || '暂时无法读取当前姿势。');
      } finally {
        if (!owner.signal.aborted) setChecking(false);
      }
    }

    async function savePose() {
      if (!dirty || !current || working) return;
      requestOwner.current?.abort();
      const owner = new AbortController();
      requestOwner.current = owner;
      setWorking(true);
      setStatus('正在保存姿势…');
      try {
        const saved = await requestPose(owner.signal, pose);
        if (owner.signal.aborted) return;
        setBase(saved);
        setLatest(saved);
        changePose(saved.pose);
        onSave(saved);
        setStatus('已保存为本书姿势，助手可以接着修改。');
      } catch (error) {
        if (owner.signal.aborted) return;
        if (error.status === 409) {
          setLatest(null);
          setStatus('本书姿势已有新版本，你的微调仍在画面上。');
          void readLatest();
        } else setStatus(error.message || '姿势未保存，你可以重试。');
      } finally {
        setWorking(false);
      }
    }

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
          { className: 'novel-pose-editor-grid', 'data-editing': editing ? '' : undefined },
          h(
            'div',
            { className: 'novel-pose-stage' },
            h('canvas', {
              ref: canvas,
              role: 'img',
              tabIndex: 0,
              'aria-label': pose.description || '可旋转的人体姿势',
            }),
            figureState === 'loading' ? h('p', { role: 'status' }, '正在加载素体…') : null,
            figureState === 'error'
              ? h(
                  'p',
                  { role: 'status' },
                  '暂时无法显示素体。',
                  ' ',
                  renderer.current
                    ? h('button', { type: 'button', onClick: () => renderer.current?.reloadFigure() }, '重试')
                    : '请关闭后重新打开。',
                )
              : null,
          ),
          editing
            ? h(
                'section',
                { className: 'novel-pose-edit-panel', 'aria-label': '微调姿势' },
                h(
                  'div',
                  { className: 'novel-pose-framing' },
                  ...[
                    ['full', '全身'],
                    ['waist-up', '半身'],
                  ].map(([key, label]) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        key,
                        disabled: working,
                        'aria-pressed': pose.framing === key,
                        onClick: () => changePose({ ...pose, framing: key }),
                      },
                      label,
                    ),
                  ),
                ),
                h(Adjustments, {
                  pose,
                  onChange: changePose,
                  disabled: working || !ready,
                  joint,
                  onJointChange: setJoint,
                  supportedJoints,
                }),
                h(
                  'div',
                  { className: 'novel-pose-edit-actions' },
                  h(
                    'button',
                    { type: 'button', disabled: !dirty || working, onClick: () => changePose(base.pose) },
                    '还原微调',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: !ready || !dirty || !current || checking || working,
                      onClick: savePose,
                    },
                    '保存姿势',
                  ),
                ),
                checking
                  ? h('p', { role: 'status' }, '正在核对本书姿势…')
                  : latest && !current
                    ? h(
                        'div',
                        { className: 'novel-pose-stale' },
                        h('p', null, '这是对话中的历史姿势。要继续本书当前姿势，请载入最新版本。'),
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: working,
                            onClick() {
                              if (
                                dirty &&
                                !globalThis.confirm('载入最新姿势会替换画面中未保存的微调。继续吗？')
                              )
                                return;
                              setBase(latest);
                              changePose(latest.pose);
                              setStatus('已载入本书当前姿势。');
                            },
                          },
                          '载入当前姿势',
                        ),
                      )
                    : !latest
                      ? h('button', { type: 'button', disabled: working, onClick: readLatest }, '重试同步')
                      : null,
              )
            : null,
        ),
        h(
          'nav',
          { 'aria-label': '姿势视角' },
          h(
            'label',
            { className: 'novel-pose-figure' },
            '素体',
            h(
              'select',
              {
                value: pose.figure,
                disabled: working || !renderer.current,
                onChange: (event) => changePose({ ...pose, figure: event.target.value }),
              },
              ...Object.entries(POSE_FIGURES).map(([value, label]) =>
                h('option', { value, key: value }, label),
              ),
            ),
          ),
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
          h(
            'button',
            {
              type: 'button',
              disabled: !ready || working,
              'aria-pressed': editing,
              onClick() {
                setEditing(!editing);
                if (!editing) void readLatest();
              },
            },
            '微调',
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

  return function PoseCard({ pose, revision, ctx, sessionId, bookId }) {
    const [open, setOpen] = React.useState(false);
    const [saved, setSaved] = React.useState(null);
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
      open
        ? h(PoseViewer, {
            snapshot: saved ?? { pose, revision },
            ctx,
            sessionId,
            bookId,
            onSave: setSaved,
            close: () => setOpen(false),
          })
        : null,
    );
  };
}
