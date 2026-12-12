import { icon } from './ui-icons.mjs';
import { openIllustrationLightbox } from './illustration-editor.mjs';

const sections = [
  ['generated', '生成批次'],
  ['characters', '人设候选'],
  ['other', '其他插图'],
];
const visualLabels = { anime: '动漫', realistic: '真人', legacy: '旧版' };

export function createIllustrationGallery(React) {
  const h = React.createElement;
  function Thumbnail({ item, chosen, urlFor, read, preview, ...button }) {
    const [fallback, setFallback] = React.useState(null);
    return h(
      'div',
      { className: 'novel-gallery-card', 'data-selected': button['aria-pressed'] },
      h(
        'button',
        {
          className: 'novel-gallery-frame',
          type: 'button',
          'aria-label': '放大插图：' + item.title,
          onClick: (event) => preview(event, item),
        },
        fallback === false
          ? h('span', null, '缩略图不可用')
          : h('img', {
              alt: '',
              loading: 'lazy',
              decoding: 'async',
              src: fallback ?? urlFor(item.imagePath) + '?size=thumb',
              onError: () => {
                if (fallback || !read) setFallback(false);
                else
                  read(item.imagePath)
                    .then(({ data }) => setFallback(data))
                    .catch(() => setFallback(false));
              },
            }),
        chosen ? h('span', { className: 'novel-gallery-chosen' }, '已定妆') : null,
        icon(React, 'zoom'),
      ),
      h(
        'button',
        {
          ...button,
          type: 'button',
          className: 'novel-gallery-thumb',
          title: item.title,
          'aria-label': '选择' + item.title + (chosen ? '，已定妆' : ''),
        },
        h('span', { className: 'novel-gallery-tick' }, button['aria-pressed'] ? icon(React, 'check') : null),
        h('span', null, item.title),
      ),
    );
  }
  return function IllustrationGallery({
    bookId,
    api,
    caption,
    setCaption,
    uploading,
    uploadStatus,
    upload,
    insert,
    close,
  }) {
    const [section, setSection] = React.useState('generated');
    const [page, setPage] = React.useState(null);
    const [picked, setPicked] = React.useState(null);
    const [notice, setNotice] = React.useState('');
    const [busy, setBusy] = React.useState(true);
    const [version, setVersion] = React.useState(0);
    const [supportsBatches, setSupportsBatches] = React.useState(true);
    const dialog = React.useRef(null);
    const request = React.useRef(null);
    const lightbox = React.useRef(null);
    const base = '/api/novels/' + bookId;
    const urlFor = (path) =>
      base +
      '/image-preview/' +
      path
        .split('/')
        .at(-1)
        .replace(/\.json$/, '');
    const read = React.useCallback(
      (path) => api('illustrations', null, { action: 'read', imagePath: path }),
      [api],
    );
    React.useLayoutEffect(() => {
      dialog.current.showModal();
      return () => lightbox.current?.remove();
    }, []);

    async function load(cursor, signal) {
      if (!supportsBatches) return api('illustrations', null, cursor ? { cursor } : {});
      const params = new URLSearchParams({ type: section });
      if (cursor) params.set('cursor', cursor);
      const response = await fetch(base + '/image-gallery?' + params, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        credentials: 'same-origin',
      });
      if (response.status === 404 && section === 'generated' && !cursor && !signal.aborted) {
        setSupportsBatches(false);
        setSection('other');
        return null;
      }
      if (!response.ok) throw new Error('暂时无法打开图集。');
      return response.json();
    }
    React.useEffect(() => {
      const owner = new AbortController();
      request.current = owner;
      setBusy(true);
      load(null, owner.signal)
        .then((result) => {
          if (result && !owner.signal.aborted) setPage(result);
        })
        .catch((error) => {
          if (!owner.signal.aborted) setNotice(error.message);
        })
        .finally(() => {
          if (!owner.signal.aborted) setBusy(false);
        });
      return () => owner.abort();
    }, [api, section, supportsBatches, version]);

    async function more() {
      const signal = request.current.signal;
      setBusy(true);
      try {
        const result = await load(page.nextCursor, signal);
        if (result && !signal.aborted) {
          const key = section === 'other' ? 'images' : 'batches';
          setPage({ ...result, [key]: [...page[key], ...result[key]] });
        }
      } catch (error) {
        if (!signal.aborted) setNotice(error.message);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    function changeSection(next) {
      request.current?.abort();
      setPicked(null);
      setNotice('');
      setPage(null);
      setSection(next);
    }
    async function checkJob(job, abandon = false) {
      if (busy) return;
      if (
        abandon &&
        !window.confirm(
          '放弃跟踪「' +
            job.caption +
            '」？远端任务可能仍在运行，重新生成可能重复计费。已有插图会保留，不会自动重试。',
        )
      )
        return;
      const signal = request.current.signal;
      setBusy(true);
      setNotice('正在核对 ComfyUI 队列和历史…');
      try {
        const response = await fetch(base + '/image-jobs/' + job.id + (abandon ? '?action=abandon' : ''), {
          method: 'POST',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          credentials: 'same-origin',
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '暂时无法核对。');
        if (signal.aborted) return;
        window.dispatchEvent(new CustomEvent('novel-image-job-updated', { detail: result }));
        setNotice(
          {
            unknown: '仍未找到回执。可稍后核对，或放弃此单后再请助手生成。',
            abandoned: '已放弃跟踪，可以请助手重新生成。',
            submitting: '任务仍在提交中，请稍后核对。',
            recovering: '系统正在核对回执，请稍后再看。',
            queued: '已找回任务，仍在排队。',
            generating: '已找回任务，正在生成。',
            retrying: '已找回回执，暂时无法同步图片。',
            'character-options': '人设图已找回，请选择定妆。',
            ready: '已找回插图。',
          }[result.status] ?? '已找到回执，但未取到成图。',
        );
        if (result.status !== 'unknown') {
          setPicked(null);
          setVersion((value) => value + 1);
        }
      } catch (error) {
        if (!signal.aborted)
          setNotice(error.name === 'TimeoutError' ? '核对超时，请刷新图集重试。' : error.message);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    async function apply() {
      if (!picked || busy) return;
      const { item, character } = picked;
      if (!character) return insert(item.imagePath, item.label || '');
      const signal = request.current.signal;
      setBusy(true);
      try {
        const response = await fetch(base + '/character-visuals', {
          method: 'PUT',
          credentials: 'same-origin',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: character.id,
            visualType: character.visualType,
            revision: character.revision,
            imagePath: item.imagePath,
          }),
        });
        const result = await response.json();
        if (!response.ok) {
          if (response.status === 409 && !signal.aborted) {
            setPicked(null);
            setVersion((value) => value + 1);
          }
          throw new Error(result.error || '定妆保存失败。');
        }
        if (!signal.aborted) {
          setPicked({ ...picked, character: result });
          setPage((previous) => ({
            ...previous,
            batches: previous.batches.map((batch) =>
              batch.character?.id === result.id && batch.character?.visualType === result.visualType
                ? { ...batch, character: result }
                : batch,
            ),
          }));
          setNotice('已设为' + visualLabels[result.visualType ?? 'legacy'] + '定妆');
          window.dispatchEvent(
            new CustomEvent('novel-character-visual-updated', {
              detail: { bookId, character: result },
            }),
          );
        }
      } catch (error) {
        if (!signal.aborted) setNotice(error.message);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    async function zoom(event, { imagePath, title }) {
      const trigger = event.currentTarget;
      const signal = request.current.signal;
      try {
        const src = supportsBatches ? urlFor(imagePath) : (await read(imagePath)).data;
        if (!signal.aborted && dialog.current?.open && !lightbox.current?.open)
          lightbox.current = openIllustrationLightbox(src, title, trigger);
      } catch (error) {
        if (!signal.aborted) setNotice(error.message);
      }
    }
    const character = picked?.character;
    const groups =
      section === 'other'
        ? page?.images?.length
          ? [{ id: 'other', images: page.images, caption: '其他插图' }]
          : []
        : (page?.batches ?? []);
    const unconfirmed = page?.unconfirmed ?? [];
    const saved = character && character.chosen === picked.item.imagePath;
    const waiting =
      character &&
      !character.chosen &&
      character.candidates.length < 2 &&
      character.candidates.includes(picked.item.imagePath);
    return h(
      'dialog',
      {
        ref: dialog,
        className: 'novel-illustration-gallery',
        'aria-label': '插画图集',
        onClose: close,
        onClick: (event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        },
      },
      h(
        'div',
        { className: 'novel-gallery-panel' },
        h(
          'header',
          null,
          h('h2', null, icon(React, 'image'), '插画图集'),
          supportsBatches
            ? h(
                'nav',
                { 'aria-label': '图集分类' },
                ...sections.map(([key, label]) =>
                  h(
                    'button',
                    {
                      key,
                      type: 'button',
                      'aria-pressed': section === key,
                      onClick: () => {
                        if (section !== key) changeSection(key);
                      },
                    },
                    label,
                  ),
                ),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              'aria-label': '关闭',
              title: '关闭',
              onClick: () => dialog.current.close(),
            },
            icon(React, 'close'),
          ),
        ),
        h(
          'div',
          { key: section, className: 'novel-gallery-content', 'aria-busy': busy },
          ...unconfirmed.map((job) =>
            h(
              'section',
              { key: job.id, className: 'novel-gallery-job' },
              h(
                'h3',
                null,
                job.character
                  ? job.character.name + ' · ' + visualLabels[job.character.visualType ?? 'legacy'] + '人设'
                  : job.caption,
                h('small', null, '未收到回执'),
              ),
              h(
                'div',
                { className: 'novel-gallery-selection' },
                h('button', { type: 'button', disabled: busy, onClick: () => checkJob(job) }, '核对任务'),
                h(
                  'button',
                  { type: 'button', disabled: busy, onClick: () => checkJob(job, true) },
                  '放弃此单',
                ),
              ),
            ),
          ),
          ...groups.map((batch) =>
            h(
              'section',
              { key: batch.id, className: 'novel-gallery-batch' },
              h(
                'h3',
                null,
                batch.character
                  ? batch.character.name +
                      ' · ' +
                      visualLabels[batch.character.visualType ?? 'legacy'] +
                      '人设'
                  : batch.caption || '插画',
                h('small', null, batch.images.length + ' 张'),
              ),
              h(
                'div',
                { className: 'novel-gallery-grid' },
                ...batch.images.map((image, index) => {
                  const title = batch.character
                    ? '候选 ' + String.fromCharCode(65 + index)
                    : image.label || '插图 ' + (index + 1);
                  const key = batch.id + '/' + image.imagePath;
                  const item = { ...image, title };
                  const selected = picked?.key === key;
                  return h(Thumbnail, {
                    key,
                    item,
                    chosen: image.imagePath === batch.character?.chosen,
                    urlFor,
                    read: supportsBatches ? null : read,
                    preview: zoom,
                    'aria-pressed': selected,
                    disabled: uploading || busy,
                    onClick: () => {
                      setNotice('');
                      setPicked(selected ? null : { key, item, character: batch.character });
                    },
                  });
                }),
              ),
            ),
          ),
          !groups.length && !unconfirmed.length && !busy && !page?.nextCursor
            ? h(
                'div',
                { className: 'novel-gallery-empty' },
                icon(React, 'image'),
                !page
                  ? h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => {
                          setNotice('');
                          setVersion((value) => value + 1);
                        },
                      },
                      '重新加载',
                    )
                  : {
                      generated: '助手生成的插图会按批次显示在这里',
                      characters: '还没有可供定妆的人设图',
                      other: '本书还没有上传的插图',
                    }[section],
              )
            : null,
          busy && !page ? h('p', { role: 'status' }, '正在载入图集…') : null,
          page?.nextCursor
            ? h('button', { type: 'button', disabled: busy, onClick: more }, '加载更多')
            : null,
        ),
        h(
          'footer',
          null,
          h(
            'div',
            { role: 'status' },
            uploading
              ? uploadStatus
              : notice || (waiting ? '等第二张候选生成后再定妆' : !picked && uploadStatus),
          ),
          picked
            ? h(
                'div',
                { className: 'novel-gallery-selection' },
                h(
                  'span',
                  { title: picked.item.title },
                  (character ? character.name + ' · ' : '') + picked.item.title,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    onClick: () => {
                      setPicked(null);
                      setNotice('');
                    },
                  },
                  '取消选择',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'novel-gallery-primary',
                    onClick: apply,
                    disabled: busy || !!waiting || !!saved,
                  },
                  saved
                    ? '已定妆'
                    : character
                      ? '设为' + visualLabels[character.visualType ?? 'legacy'] + '定妆'
                      : '插入正文',
                ),
              )
            : h(
                'div',
                { className: 'novel-gallery-upload' },
                groups.length ? h('small', null, '点图放大，勾选后使用') : null,
                h('input', {
                  disabled: uploading,
                  value: caption,
                  maxLength: 160,
                  'aria-label': '新插图图注',
                  placeholder: '上传图注（选填）',
                  onChange: (event) => setCaption(event.target.value),
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: uploading,
                    onClick: () => {
                      setNotice('');
                      upload();
                    },
                    className: 'novel-gallery-primary',
                  },
                  icon(React, 'upload'),
                  uploading ? '上传中…' : '上传并插入',
                ),
              ),
        ),
      ),
    );
  };
}
