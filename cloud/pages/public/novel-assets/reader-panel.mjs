import { icon } from './ui-icons.mjs';

const topics = [
  ['outline', '剧情走向', '追到这儿，你最盼着接下来发生什么？哪段前文让你有这种期待？'],
  ['user', '人物选择', '你现在最牵挂谁？如果接下来要做一个艰难的选择，你希望这个人怎么选？'],
  ['search', '细节伏笔', '有没有哪个看似不起眼的细节你一直记着？你想看它怎样再出现？'],
  ['book', '聊聊设定', '书里哪个设定最吸引你？你还想通过什么具体场面了解它？'],
];
export function createReaderPanel(React) {
  const h = React.createElement;
  return function ReaderPanel({ book, path, hash, title, dirty, open, onIdea }) {
    const feed = React.useRef(null),
      request = React.useRef(null),
      follow = React.useRef(true);
    const [rows, setRows] = React.useState([]),
      [draft, setDraft] = React.useState(''),
      [reply, setReply] = React.useState(''),
      [pending, setPending] = React.useState(''),
      [scope, setScope] = React.useState(null),
      [error, fail] = React.useState('');
    const busy = !!pending;
    function stop() {
      const active = request.current;
      if (!active) return;
      request.current = null;
      active.abort();
      setPending('');
      setReply('');
      setDraft(pending);
    }
    function clear() {
      stop();
      setRows([]);
      setScope(null);
      fail('');
    }
    React.useEffect(
      () => () => {
        request.current?.abort();
        request.current = null;
      },
      [],
    );
    React.useEffect(() => {
      if (open && (pending || rows.length || error) && follow.current && feed.current)
        feed.current.scrollTop = feed.current.scrollHeight;
    }, [open, pending, rows, reply, error]);
    async function ask(value) {
      const question = value.trim();
      if (!question || dirty || request.current || !path) return;
      const current = new AbortController();
      request.current = current;
      follow.current = true;
      setPending(question);
      fail('');
      setDraft('');
      setReply('');
      try {
        const res = await fetch('/api/novels/' + book + '/reader-discussion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Novel-Reader': 'discuss' },
          body: JSON.stringify({
            path,
            hash,
            question,
            version: scope?.version,
            history: rows
              .slice(-6)
              .map(({ question, answer }) => ({ question, answer: answer.slice(0, 4000) })),
          }),
          signal: current.signal,
        });
        if (!res.ok) throw Error((await res.json().catch(() => null))?.error || '连接失败，请稍后重试。');
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let answer = '',
          carry = '',
          complete = false;
        while (true) {
          const part = await reader.read();
          if (current.signal.aborted) return;
          if (part.done) break;
          const lines = (carry + part.value).split('\n');
          carry = lines.pop();
          for (const line of lines) {
            if (!line) continue;
            const event = JSON.parse(line);
            if (event.error) throw Error(event.error);
            if (event.scope) setScope(event.scope);
            if (event.text) {
              answer += event.text;
              setReply(answer);
            }
            if (event.done) complete = true;
          }
        }
        if (!complete || !answer) throw Error('连接中断了，请重新发送。');
        setRows((old) => [...old, { question, answer }]);
      } catch (e) {
        if (!current.signal.aborted) {
          fail(e instanceof TypeError || e instanceof SyntaxError ? '连接未就绪，请稍后重试。' : e.message);
          setDraft(question);
        }
      } finally {
        if (request.current === current) {
          request.current = null;
          setPending('');
          setReply('');
        }
      }
    }
    const topicButtons = h(
      'div',
      { className: 'nh-reader-topics' },
      ...topics.map(([glyph, label, q]) =>
        h(
          'button',
          {
            type: 'button',
            key: label,
            disabled: dirty || busy || !path || !!draft.trim(),
            onClick: () => ask(q),
          },
          icon(React, glyph),
          label,
        ),
      ),
    );
    return h(
      'section',
      { className: 'nh-reader', 'aria-label': '书友共讨' },
      h(
        'div',
        { className: 'nh-reader-inner' },
        h(
          'header',
          null,
          icon(React, 'book'),
          h('small', { title }, '读至 · ' + title),
          rows.length
            ? h(
                'button',
                { type: 'button', disabled: busy, onClick: clear },
                icon(React, 'trash'),
                '清空讨论',
              )
            : null,
        ),
        h(
          'div',
          {
            className: 'nh-reader-feed',
            ref: feed,
            onScroll: (e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 50;
            },
          },
          !rows.length && !busy
            ? h(
                'div',
                { className: 'nh-reader-intro' },
                icon(React, 'chat'),
                h('h2', null, '读到这儿，想聊点什么？'),
                h('p', null, '听听一路追更的书友在期待什么。'),
                topicButtons,
              )
            : null,
          ...[...rows, ...(busy ? [{ question: pending, answer: reply }] : [])].map(
            ({ question, answer }, i) =>
              h(
                'article',
                { key: i },
                h('div', { className: 'nh-reader-question' }, question),
                h('b', null, '追更书友'),
                h('div', { className: 'nh-reader-text' }, answer || '正在读前文…'),
                onIdea && i < rows.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'nh-reader-pass',
                        disabled: busy || dirty,
                        title: '放入当前稿的创作对话，发送前可以编辑',
                        onClick: () => {
                          try {
                            onIdea(
                              '请结合当前稿的情节考虑这条书友建议，给出适合本稿的发展方案。\n\n我问书友：' +
                                question +
                                '\n书友建议：' +
                                answer,
                            );
                            fail('');
                          } catch (e) {
                            fail(e.message);
                          }
                        },
                      },
                      icon(React, 'spark'),
                      '交给助手',
                    )
                  : null,
              ),
          ),
          error ? h('p', { role: 'alert' }, error) : null,
        ),
        h(
          'footer',
          null,
          dirty || !path
            ? h(
                'p',
                { role: 'status' },
                dirty ? '本章还有未保存的改动，保存后再聊。' : '先打开一章正文，再来聊聊。',
              )
            : null,
          h(
            'small',
            null,
            scope
              ? '目录第 ' +
                  scope.first +
                  (scope.last === scope.first ? '' : '–' + scope.last) +
                  ' 章 · ' +
                  scope.characters.toLocaleString() +
                  ' 字符' +
                  (scope.partial ? ' · 含节选' : '') +
                  ' · 切章或刷新清空讨论'
              : '只读到本章 · 切章或刷新清空讨论',
          ),
          h(
            'form',
            {
              onSubmit: (e) => {
                e.preventDefault();
                ask(draft);
              },
            },
            h('textarea', {
              rows: 2,
              'aria-label': '和书友聊聊',
              maxLength: 2000,
              value: draft,
              onChange: (e) => setDraft(e.target.value),
              placeholder: rows.length ? '接着聊，或提出你的想法…' : '说说你的想法，或问问书友…',
              disabled: busy || dirty || !path,
              onKeyDown: (e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  !matchMedia('(pointer: coarse)').matches
                ) {
                  e.preventDefault();
                  ask(draft);
                }
              },
            }),
            busy
              ? h('button', { type: 'button', onClick: stop }, '停止')
              : h('button', { type: 'submit', disabled: !draft.trim() || dirty || !path }, '发送'),
          ),
        ),
      ),
    );
  };
}
