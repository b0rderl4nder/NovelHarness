import { createManuscriptDialog, rememberManuscript, stageIdea } from './manuscripts.mjs';
import { mountLibrary } from './studio.mjs';
import { openNovel, bookPresentation } from './bridge-core.mjs';
import { bindWorkspaceNavigator } from './workspace-navigation.mjs';
import { conversationTitle } from './conversation-title.mjs';
import { bindVisibleViewport } from './visual-viewport.mjs';
import { resetBookConversation } from './conversation-reset.mjs';
import { createTitleEditor, renameConversation, renameBook } from './title-editor.mjs';
import { icon } from './ui-icons.mjs';
import { createReview } from './writing-settings.mjs';
import { createAssistantSplitter } from './assistant-splitter.mjs';
import {
  bookActivities,
  subscribeBookActivities,
  requireBookSession,
  stopBookActivity,
} from './native-activity.mjs';

// One navigation owner, one native application frame. Library, account, books
// and conversations share the same settings/session services and VFS owner.
export function installApplication(ctx, React, { createPortal } = {}) {
  const h = React.createElement;
  const owner = new AbortController();
  ctx.effect(() => () => owner.abort(), 'novel: book navigation lifetime');
  const accounts = globalThis.document?.body?.dataset.nhAccounts === 'true';
  if (accounts) {
    const bus = new BroadcastChannel('nh-logout');
    bus.onmessage = () => location.replace('/');
    ctx.effect(() => () => bus.close(), 'novel: account signout');
  }
  const anonymous = globalThis.document?.body?.dataset.novelAuth === 'anonymous';
  const TitleEditor = createTitleEditor(React);
  const Review = createReview(React, ctx);
  const ManuscriptDialog = createManuscriptDialog(React);
  const AssistantSplitter = createAssistantSplitter(React);
  ctx.effect(() => bindVisibleViewport(), 'novel: original browser visual viewport');
  let modelLauncher;
  let Editor;
  let navigationRevision = 0;
  let initialRevision;
  let view = {
    area: 'library',
    assistant: false,
    request: null,
    revision: 0,
    composerHost: null,
    composerSessionId: null,
    authorInput: false,
  };
  const listeners = new Set();
  const publish = (patch) => {
    view = { ...view, ...patch, revision: view.revision + 1 };
    for (const listener of listeners) listener();
  };
  const remember = (view) => {
    try {
      sessionStorage.setItem('novel-last-view', view);
    } catch {}
  };
  const bookView = (patch) => {
    navigationRevision++;
    publish({ ...patch, area: 'book' });
    ctx.layout.selectPanel(null);
    remember('book');
    globalThis.history?.replaceState(globalThis.history.state, '', '/');
  };
  const navigation = {
    readerIdea(bookId, sessionId, prompt) {
      stageIdea(ctx, bookId, sessionId, prompt);
      publish({ ideaRevision: view.revision + 1 });
    },
    bindEditor(component) {
      Editor = component;
      publish({});
    },
    dialogue() {
      bookView({ assistant: true });
    },
    manuscript() {
      bookView({ assistant: false });
    },
    authorInput(enabled) {
      if (view.authorInput !== enabled) publish({ authorInput: enabled });
    },
    reveal(bookId, params) {
      const row = Object.values(ctx.sessions.list.getSnapshot().byId).find(
        (row) => (row.retainedBy.mainView ?? 0) > 0,
      );
      if (row?.cwd !== '/workspace/novels/' + bookId) return false;
      if (ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded();
      bookView({ assistant: false, request: { params, revision: view.revision + 1 } });
      return true;
    },
    bindModels(callback) {
      modelLauncher = callback;
      return () => {
        if (modelLauncher === callback) modelLauncher = undefined;
      };
    },
    openModels() {
      if (!modelLauncher) throw new Error('模型设置尚未就绪，请稍后重试。');
      modelLauncher();
    },
    library() {
      navigationRevision++;
      publish({ area: 'library' });
      ctx.layout.selectPanel('novel-library');
      remember('library');
      history.replaceState(history.state, '', '/?view=library');
    },
    account() {
      navigationRevision++;
      publish({ area: 'account' });
      ctx.layout.selectPanel('novel-account');
      remember('account');
      history.replaceState(history.state, '', '/?view=account');
    },
    async book(book, { dialogue = false } = {}) {
      const revision = ++navigationRevision;
      // Default view belongs to this navigation intent, not to its potentially
      // late completion. Never close an assistant the author opened meanwhile.
      publish({ assistant: false, request: null, manuscripts: null });
      try {
        const result = await openNovel(ctx, {
          url: location.origin + '/?novel=' + book.id,
          signal: owner.signal,
          prepareDraft: false,
          receipt: book,
        });
        if (revision !== navigationRevision || result?.kind === 'cancelled') return;
        // Keep the current library responsive until the NEW native session is
        // selected. Showing the last book first mounts/reads the wrong editor
        // and competes with the book the author is actually opening.
        ctx.layout.selectPanel(null);
        rememberManuscript(book);
        publish({ area: 'book', assistant: dialogue });
        remember('book');
        history.replaceState(history.state, '', '/');
        return result;
      } catch (error) {
        if (revision !== navigationRevision || error.name === 'AbortError') return;
        navigation.library();
        throw error;
      }
    },
    session(book, id) {
      navigationRevision++;
      requireBookSession(ctx, book, id);
      rememberManuscript(book);
      ctx.uiWorkspace.openSession(id);
      ctx.layout.selectPanel(null);
      publish({ assistant: true, request: null, area: 'book' });
      remember('book');
      history.replaceState(history.state, '', '/');
    },
    initial() {
      // The native catalog restoration may finish after the first paint. It
      // may be reconciled once ready, but never over a newer author gesture.
      if (initialRevision !== undefined && navigationRevision !== initialRevision) return;
      const url = new URL(location.href);
      // A model-settings deep link opens native chrome, not a different book
      // or main panel. Only an explicit book-open request owns that change.
      if (url.searchParams.has('novel')) {
        publish({ area: 'book' });
        remember('book');
        initialRevision = navigationRevision;
        return;
      }
      if (url.searchParams.get('view') === 'account') navigation.account();
      else if (url.searchParams.get('view') === 'library') navigation.library();
      else {
        let previous;
        try {
          previous = sessionStorage.getItem('novel-last-view');
        } catch {}
        if (previous !== 'book') navigation.library();
        else publish({ area: 'book' });
      }
      initialRevision = navigationRevision;
    },
  };
  ctx.effect(() => bindWorkspaceNavigator(navigation), 'novel: workspace presentation routing');
  ctx.effect(
    () =>
      ctx.on('novel/input-submitted', ({ sessionId, source }) => {
        // Native UI gestures fire after actual message adjudication/commit. Writing
        // actions use programmatic submit (no source); they keep their review view.
        // No text copy, transient pending-echo observer or guessed keyboard event.
        if (!['enter', 'click'].includes(source)) return;
        const row = ctx.sessions.list.getSnapshot().byId[sessionId];
        if ((row?.retainedBy.mainView ?? 0) > 0 && /^\/workspace\/novels\/b-[a-f0-9]{32}$/.test(row.cwd))
          navigation.dialogue();
      }),
    'novel: original native message submission',
  );
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const snapshot = () => view;
  const bindComposerHost = (composerHost, composerSessionId) => {
    if (view.composerHost !== composerHost || view.composerSessionId !== composerSessionId)
      publish({ composerHost, composerSessionId });
  };
  // Relocate the ORIGINAL native subtree, including approvals and queue/stop
  // controls. A stable portal target keeps the input's DOM, focus and selection
  // intact when switching between manuscript and conversation. No draft copy.
  function NativeComposer({ composer, sessionId }) {
    const state = React.useSyncExternalStore(subscribe, snapshot);
    const host = state.composerHost;
    return createPortal && host && state.composerSessionId === sessionId
      ? createPortal(composer, host, 'native-novel-composer')
      : composer;
  }
  function NovelDesk({ useSessions, conversation }) {
    const state = React.useSyncExternalStore(subscribe, snapshot);
    const panes = React.useRef(null);
    const assistantId = React.useId();
    const [readerHost, setReaderHost] = React.useState(null);
    const [readerSession, setReaderSession] = React.useState(null);
    const [actionHost, setActionHost] = React.useState(null);
    const [headingHost, setHeadingHost] = React.useState(null);
    const [resetting, setResetting] = React.useState(false);
    const [resetError, setResetError] = React.useState('');
    const session = useSessions((list) =>
      Object.values(list.byId).find((row) => (row.retainedBy.mainView ?? 0) > 0),
    );
    // Pending questions/approvals belong to the ORIGINAL composer chain. Keep
    // that chain visible even when an optional manuscript tab hides ordinary
    // writing input, including after reload. Never switch the author's page.
    const statuses = React.useSyncExternalStore(
      ctx.uiSession.sessionStatus.subscribe,
      ctx.uiSession.sessionStatus.getSnapshot,
    );
    const needsAnswer = !!statuses.get(session?.id)?.pendingInteraction;
    const bookId = /^\/workspace\/novels\/(b-[a-f0-9]{32})$/.exec(session?.cwd ?? '')?.[1];
    const readerMode = !!bookId && state.assistant && !needsAnswer && readerSession === session.id;
    React.useEffect(() => {
      setReaderSession(null);
    }, [session?.id, state.ideaRevision]);
    React.useEffect(() => {
      if (needsAnswer || !state.assistant) setReaderSession(null);
    }, [needsAnswer, state.assistant]);
    const bindSessionComposerHost = React.useCallback(
      (node) => bindComposerHost(node, session?.id),
      [session?.id],
    );
    React.useEffect(() => {
      // Retire a previously persisted manuscript drawer, without deleting its
      // record, touching files or closing an unrelated native file inspector.
      const retire = () => {
        if (ctx.sidebarRight.active()?.kind === 'novel-manuscript' && ctx.sidebarRight.isExpanded())
          ctx.sidebarRight.toggleExpanded();
      };
      retire();
      const a = ctx.sidebarRight.openTabs.subscribe(retire);
      const b = ctx.sidebarRight.mounted.subscribe(retire);
      return () => {
        a();
        b();
      };
    }, [bookId]);
    return h(
      'main',
      {
        className: 'novel-desk',
        'data-has-book': bookId ? 'true' : 'false',
        'data-assistant': state.assistant ? 'open' : 'closed',
        'data-running': session?.running ? 'true' : 'false',
        'aria-label': '小说创作工作台',
      },
      h(
        'header',
        { className: 'novel-desk-bar' },
        bookId
          ? h('div', { className: 'novel-desk-heading-host', ref: setHeadingHost })
          : h('span', { className: 'novel-desk-label' }, '未关联作品'),
        bookId
          ? h(
              'button',
              {
                type: 'button',
                className: 'nh-switch-manuscript',
                'aria-label': '切换书稿',
                title: '切换书稿或新建对话',
                onClick: () => publish({ manuscripts: { session: session.id, screen: 'switch' } }),
              },
              '书稿',
              icon(React, 'down'),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            'aria-expanded': state.assistant,
            'data-variant': 'primary',
            onClick: () =>
              !bookId && state.assistant
                ? navigation.library()
                : state.assistant
                  ? navigation.manuscript()
                  : navigation.dialogue(),
          },
          icon(React, state.assistant ? 'left' : 'spark'),
          bookId ? (state.assistant ? '返回书稿' : '创作助手') : state.assistant ? '返回书库' : '对话历史',
        ),
        resetError ? h('p', { role: 'alert', className: 'novel-reset-error' }, resetError) : null,
      ),
      h(
        'div',
        { className: 'novel-desk-panes', ref: panes },
        bookId && Editor
          ? h(
              'div',
              { className: 'novel-desk-writing' },
              h(Editor, {
                key: bookId,
                bookId,
                sessionId: session.id,
                navigation: state.request,
                onDialogue: navigation.dialogue,
                actionHost,
                readerMode,
                readerHost,
                headingHost,
              }),
            )
          : !state.assistant
            ? h(
                'section',
                { className: 'novel-desk-empty' },
                h('h1', null, '打开一本小说，开始创作'),
                h('button', { onClick: navigation.library }, '前往书库'),
              )
            : null,
        bookId && state.assistant ? h(AssistantSplitter, { panes, assistantId }) : null,
        // Exactly one original Conversation subtree, kept mounted while browsing
        // the manuscript so streaming, approvals and the unsent draft survive.
        h(
          'div',
          { className: 'novel-assistant-column' },
          bookId && state.assistant
            ? h(
                'div',
                { className: 'nh-chat-bar' },
                h(
                  'div',
                  { className: 'nh-chat-switch', role: 'group', 'aria-label': '对话方式' },
                  ...[false, true].map((reader) =>
                    h(
                      'button',
                      {
                        key: String(reader),
                        type: 'button',
                        'aria-pressed': reader === readerMode,
                        disabled: reader && needsAnswer,
                        title: reader && needsAnswer ? '请先处理助手的问题' : undefined,
                        onClick: () => setReaderSession(reader ? session.id : null),
                      },
                      icon(React, reader ? 'chat' : 'spark'),
                      reader ? '书友共讨' : '创作对话',
                    ),
                  ),
                ),
                !readerMode
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'nh-new-chat',
                        title: '新对话',
                        'aria-label': '新对话',
                        onClick: () => publish({ manuscripts: { session: session.id, screen: 'new' } }),
                      },
                      icon(React, 'plus'),
                      h('span', null, '新对话'),
                    )
                  : null,
                !readerMode && !needsAnswer
                  ? h('div', { className: 'nh-chat-tools', ref: setActionHost })
                  : null,
                !readerMode
                  ? h(
                      'button',
                      {
                        type: 'button',
                        disabled: resetting,
                        className: 'nh-clear-chat',
                        'aria-label': resetting ? '正在清空…' : '清空聊天',
                        title:
                          '清空聊天。只重开当前聊天；正文、大纲、记忆、设定和草稿仍保留。另写一稿请选新对话。',
                        onClick: async () => {
                          const running = !!session.running || !!statuses.get(session.id)?.pendingInteraction;
                          if (
                            !globalThis.confirm(
                              running
                                ? '停止当前生成并重开聊天？只清对话，书内记忆、设定、草稿、大纲和正文仍可被AI读取。另写一稿请选“新对话”。'
                                : '重开当前聊天？只清对话，书内记忆、设定、草稿、大纲和正文仍可被AI读取。另写一稿请选“新对话”。',
                            )
                          )
                            return;
                          setResetting(true);
                          setResetError('');
                          const revision = ++navigationRevision;
                          try {
                            await resetBookConversation(ctx, session, {
                              stopActivity: running,
                              isCurrent: () => revision === navigationRevision,
                            });
                            navigation.dialogue();
                          } catch (error) {
                            if (error.name !== 'AbortError') setResetError(error.message);
                          } finally {
                            setResetting(false);
                          }
                        },
                      },
                      icon(React, 'trash'),
                    )
                  : null,
              )
            : null,
          bookId ? h('div', { className: 'nh-reader-host', ref: setReaderHost, hidden: !readerMode }) : null,
          h(
            'aside',
            {
              className: 'novel-desk-assistant',
              id: assistantId,
              'aria-label': '创作助手对话',
              hidden: !state.assistant || readerMode,
            },
            conversation,
            bookId && session.blank && !session.running && !needsAnswer
              ? h(
                  'div',
                  { className: 'novel-conversation-intro' },
                  icon(React, 'spark'),
                  h('strong', null, '创作助手'),
                  h('span', null, '输入写作要求，或用 @ 引用书中资料。'),
                )
              : null,
          ),
          bookId
            ? h(
                'section',
                {
                  className: 'novel-author-dock',
                  'aria-label': '创作要求与操作',
                  'data-pending-interaction': needsAnswer ? 'true' : 'false',
                  hidden: readerMode || (!state.assistant && !state.authorInput && !needsAnswer),
                },
                ...(globalThis.document?.body?.dataset?.novelEngine === 'n' && state.assistant
                  ? [h(Review, { id: session.id, key: session.id })]
                  : []),
                h('div', {
                  key: 'composer',
                  className: 'novel-author-input',
                  ref: bindSessionComposerHost,
                  'data-session-id': session.id,
                }),
              )
            : null,
        ),
      ),
      bookId && state.manuscripts?.session === session.id && state.area === 'book'
        ? h(ManuscriptDialog, {
            key: session.id,
            id: bookId,
            initial: state.manuscripts.screen,
            decorate: (book) => bookPresentation(book, ctx.workspaces.list.getSnapshot()),
            onClose: () => publish({ manuscripts: null }),
            onOpen: async (book, dialogue, prompt) => {
              const result = await navigation.book(book, { dialogue });
              if (result && prompt) {
                try {
                  stageIdea(ctx, book.id, result.sessionId, prompt);
                } catch (e) {
                  setResetError('新稿已创建，提炼要求未放入输入框。' + e.message);
                }
              }
            },
            onContinue: async () => {
              const workspace = ctx.workspaces.list.getSnapshot().items.find((w) => w.path === session.cwd);
              if (!workspace) throw Error('当前书稿尚未就绪，请稍后再试。');
              const signal = ctx.layout.beginNavigation();
              const id = await ctx.sessions.create({ workspaceId: workspace.workspaceId });
              signal.throwIfAborted();
              if (id === session.id) throw Error('未能新开对话，原对话已保留。');
              ctx.uiWorkspace.openSession(id);
              setReaderSession(null);
              navigation.dialogue();
            },
          })
        : null,
    );
  }
  function NovelSidebar({ collapsed, settings, useSessions, useWorkspaces }) {
    const wide = !collapsed;
    const area = React.useSyncExternalStore(subscribe, snapshot).area;
    const catalog = useSessions((value) => value);
    const workspaces = useWorkspaces((value) => value);
    const current = Object.values(catalog.byId).find((row) => (row.retainedBy.mainView ?? 0) > 0);
    const workspace = workspaces.items.find((item) => item.path === current?.cwd);
    const isBook = /^\/workspace\/novels\/b-[a-f0-9]{32}$/.test(current?.cwd ?? '');
    const archived = new Set(workspaces.archivedSessionIds ?? []);
    const conversations = Object.values(catalog.byId)
      .filter(
        (row) =>
          row.cwd === current?.cwd &&
          row.origin !== 'subagent' &&
          !archived.has(row.id) &&
          (!row.blank || row.id === current?.id),
      )
      .sort(
        (a, b) =>
          (Number(b.updatedAt) || Date.parse(b.updatedAt) || 0) -
          (Number(a.updatedAt) || Date.parse(a.updatedAt) || 0),
      );
    const [visible, setVisible] = React.useState(30);
    const past = Object.values(catalog.byId).filter(
      (row) => row.cwd === current?.cwd && row.origin !== 'subagent' && archived.has(row.id),
    );
    const title = (row) => (row.blank ? '空白对话' : conversationTitle(row.title));
    return h(
      'aside',
      {
        className: 'novel-studio-sidebar',
        'data-wide': wide ? 'true' : 'false',
        'aria-label': '创作导航',
        onClick: (event) => {
          if (
            wide &&
            globalThis.matchMedia?.('(max-width: 1023px)').matches &&
            event.target.closest(
              'a, .novel-studio-brand, .novel-studio-links button, .novel-studio-conversations [data-open-conversation], .novel-studio-settings button',
            )
          )
            ctx.layout.toggleSidebar();
        },
      },
      h(
        'button',
        {
          className: 'novel-studio-brand',
          onClick: navigation.library,
          title: '小说库',
          'aria-label': '小说工作台',
        },
        icon(React, 'book'),
        wide ? h('span', null, '小说工作台') : null,
      ),
      h(
        'button',
        {
          className: 'novel-sidebar-toggle',
          onClick: () => ctx.layout.toggleSidebar(),
          'aria-label': wide ? '收起导航' : '展开导航',
          title: wide ? '收起导航' : '展开导航',
          'aria-expanded': wide,
        },
        icon(React, 'panel'),
      ),
      h(
        'nav',
        { className: 'novel-studio-links' },
        h(
          'a',
          {
            href: '/novels/',
            'aria-label': '小说库',
            title: '小说库',
            'aria-current': area === 'library' ? 'page' : undefined,
            onClick: (e) => {
              e.preventDefault();
              navigation.library();
            },
          },
          icon(React, 'library'),
          wide ? h('span', null, '我的书库') : null,
        ),
        h(
          'button',
          {
            onClick: navigation.manuscript,
            title: '当前作品',
            'aria-label': '当前作品',
            disabled: !isBook,
            'aria-current': area === 'book' ? 'page' : undefined,
          },
          icon(React, 'file'),
          wide ? h('span', null, '当前作品') : null,
        ),
      ),
      wide && workspace
        ? h(
            isBook ? 'section' : 'details',
            { className: 'novel-studio-conversations', 'aria-label': '作品对话' },
            isBook ? h('h2', null, workspace.title || '当前作品') : h('summary', null, '对话历史'),
            isBook
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      if (globalThis.matchMedia?.('(max-width: 1023px)').matches) ctx.layout.toggleSidebar();
                      if (area !== 'book') navigation.manuscript();
                      publish({ manuscripts: { session: current.id, screen: 'new' } });
                    },
                  },
                  icon(React, 'plus'),
                  '新对话',
                )
              : null,
            ...conversations.slice(0, visible).map((row) =>
              h(
                'div',
                { key: row.id, className: 'novel-session-row', 'data-session-id': row.id },
                h(
                  'button',
                  {
                    type: 'button',
                    'data-open-conversation': true,
                    'aria-current': row.id === current.id ? 'true' : undefined,
                    title: title(row),
                    onClick: () => {
                      ctx.uiWorkspace.openSession(row.id);
                      navigation.dialogue();
                    },
                  },
                  icon(React, 'chat'),
                  h('span', null, (row.running ? '◌ ' : '') + title(row)),
                ),
                h(TitleEditor, {
                  value: title(row),
                  label: '对话标题',
                  disabled: !!row.blank,
                  onSave: (value) => renameConversation(ctx, row.id, value, row.title),
                }),
              ),
            ),
            conversations.length > visible
              ? h('button', { onClick: () => setVisible(visible + 30) }, '显示更多对话')
              : null,
            past.length
              ? h(
                  'details',
                  { className: 'novel-archived-conversations' },
                  h('summary', null, '归档对话 · ' + past.length),
                  ...past.slice(0, visible).map((row) =>
                    h(
                      'button',
                      {
                        key: row.id,
                        type: 'button',
                        title: title(row),
                        'data-open-conversation': true,
                        onClick: () => {
                          ctx.uiWorkspace.openSession(row.id);
                          navigation.dialogue();
                        },
                      },
                      title(row),
                    ),
                  ),
                  past.length > visible
                    ? h('button', { onClick: () => setVisible(visible + 30) }, '显示更多归档')
                    : null,
                )
              : null,
          )
        : null,
      h('div', { className: 'novel-studio-settings' }, settings),
      h(
        'a',
        {
          href: '/account/',
          'aria-label': accounts ? '账号与连接设置' : '数据与访问',
          title: accounts ? '账号与连接设置' : '数据与访问',
          onClick: (e) => {
            e.preventDefault();
            if (accounts && modelLauncher) modelLauncher('nh-connections');
            else navigation.account();
          },
        },
        icon(React, 'user'),
        wide ? h('span', null, accounts ? '账号与连接设置' : '数据与访问') : null,
      ),
    );
  }
  ctx.effect(
    () =>
      ctx.slots.inject('novel.composer', () =>
        ctx.slots.register({ name: 'novel.composer' }, NativeComposer),
      ),
    'novel: single native author input',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('novel.workspace', () => ctx.slots.register({ name: 'novel.workspace' }, NovelDesk)),
    'novel: manuscript-first main workspace',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('novel.navigation', () =>
        ctx.slots.register({ name: 'novel.navigation' }, NovelSidebar),
      ),
    'novel: author navigation',
  );
  function Library() {
    const ref = React.useRef(null);
    const [layout, change] = React.useState(() => {
      try {
        return localStorage.getItem('novel-shelf') === 'tiles' ? 'tiles' : 'rows';
      } catch {
        return 'rows';
      }
    });
    React.useEffect(
      () =>
        mountLibrary(ref.current, {
          navigateBook: navigation.book,
          renameBook: async (book, title) => {
            await renameBook(ctx, book, title);
          },
          decorateBook: (book) => bookPresentation(book, ctx.workspaces.list.getSnapshot()),
          subscribeBooks: (fn) => ctx.workspaces.list.subscribe(fn),
          getActivity: (book) => bookActivities(ctx, book),
          subscribeActivity: (fn) => subscribeBookActivities(ctx, fn),
          navigateSession: navigation.session,
          stopActivity: (book, id) => stopBookActivity(ctx, book, id),
          refreshActivity: () => ctx.sessions.refresh(),
          archiveBookSessions: async (book, replacement) => {
            // Native archive reconciliation may unmount the library when the
            // selected session closes. Navigation belongs to this root app,
            // not to an already disposed card/management component.
            const revision = ++navigationRevision;
            let warning = '';
            try {
              await ctx.sessions.refresh();
              const rows = Object.values(ctx.sessions.list.getSnapshot().byId).filter(
                (row) => row.cwd === book.root && row.origin !== 'subagent',
              );
              for (const row of rows) await ctx.workspaces.archiveSession(row.id, { stopActivity: false });
            } catch {
              warning = '旧聊天未完全归档，原记录保留；新书不会继承旧对话。';
            }
            if (revision === navigationRevision) {
              if (replacement) await navigation.book(replacement);
              else navigation.library();
            }
            return { handled: true, warning };
          },
        }),
      [],
    );
    return h(
      'main',
      { className: 'novel-application novel-library', ref, 'aria-label': '小说库', 'data-shelf': layout },
      h(
        'header',
        { className: 'novel-app-heading' },
        h('h1', { id: 'library-title' }, '我的小说'),
        h(
          'button',
          {
            className: 'novel-layout-switch',
            type: 'button',
            title: layout === 'rows' ? '切换到卡片' : '切换到列表',
            'aria-label': layout === 'rows' ? '切换到卡片' : '切换到列表',
            onClick: () => {
              const key = layout === 'rows' ? 'tiles' : 'rows';
              change(key);
              try {
                localStorage.setItem('novel-shelf', key);
              } catch {}
            },
          },
          icon(React, layout === 'rows' ? 'grid' : 'list'),
        ),
        h(
          'button',
          { id: 'new-book', type: 'button', 'aria-controls': 'create-guide', 'aria-expanded': false },
          icon(React, 'plus'),
          '新建小说',
        ),
      ),
      h(
        'section',
        { className: 'novel-create-guide', id: 'create-guide', hidden: true, 'aria-label': '新建小说引导' },
        h('h2', { id: 'create-step-title' }, '1 / 2 · 为作品命名'),
        h(
          'form',
          { id: 'seed-form' },
          h(
            'div',
            { id: 'create-identity' },
            h('label', { htmlFor: 'book-title' }, '书名'),
            h('input', {
              id: 'book-title',
              maxLength: 120,
              required: true,
              placeholder: '暂定名也可以',
              autoComplete: 'off',
            }),
            h('label', { htmlFor: 'book-genre' }, '类型（选填）'),
            h('input', {
              id: 'book-genre',
              list: 'book-genres',
              maxLength: 80,
              placeholder: '选择或自由输入',
            }),
            h(
              'datalist',
              { id: 'book-genres' },
              ...['玄幻', '仙侠', '悬疑', '科幻', '都市', '言情', '奇幻', '历史'].map((name) =>
                h('option', { key: name, value: name }),
              ),
            ),
          ),
          h(
            'div',
            { id: 'create-premise', hidden: true },
            h('label', { htmlFor: 'seed' }, '故事起点（选填）'),
            h('textarea', {
              id: 'seed',
              rows: 4,
              maxLength: 12000,
              placeholder: '一句灵感或一段简介。也可以留空，进书后再规划。',
            }),
            h('p', { className: 'novel-app-hint' }, '保存为作品资料，不会发送对话或自动调用 AI。'),
          ),
          h(
            'div',
            { className: 'seed-actions' },
            h('button', { id: 'create-dismiss', type: 'button' }, '取消建书'),
            h('button', { id: 'create-back', type: 'button', hidden: true }, '上一步'),
            h('button', { id: 'create-next', type: 'button' }, '下一步'),
            h('button', { id: 'create-book', type: 'submit', hidden: true }, '创建并打开'),
          ),
        ),
      ),
      h(
        'div',
        { className: 'status-row' },
        h('p', { id: 'status', role: 'status', 'aria-live': 'polite' }, '正在读取书库…'),
        h('button', { id: 'cancel', hidden: true, type: 'button' }, '停止'),
      ),
      h(
        'section',
        { id: 'import-preview', className: 'preview', hidden: true },
        h('h2', { id: 'preview-heading' }, '导入预览'),
        h('p', { id: 'preview-title' }),
        h('p', { id: 'preview-counts' }),
        h('p', { id: 'preview-warning' }),
        h(
          'div',
          { className: 'actions' },
          h('button', { id: 'upload' }, '确认导入'),
          h('button', { id: 'dismiss' }, '取消'),
        ),
      ),
      h(
        'div',
        { className: 'section-heading' },
        h(
          'div',
          { className: 'novel-library-filter' },
          icon(React, 'search'),
          h('input', {
            id: 'book-search',
            type: 'search',
            'aria-label': '搜索小说',
            placeholder: '搜索书名',
            autoComplete: 'off',
          }),
        ),
        h('span', { id: 'library-count', className: 'novel-library-count', 'aria-live': 'polite' }),
        h(
          'div',
          { className: 'novel-library-tools' },
          h(
            'label',
            { className: 'import-button', htmlFor: 'project-file' },
            icon(React, 'download'),
            '导入 / 恢复',
            h('input', { id: 'project-file', type: 'file', accept: '.json,application/json' }),
          ),
          h(
            'button',
            { id: 'show-trash', type: 'button', 'aria-controls': 'books' },
            icon(React, 'trash'),
            h('span', { id: 'trash-label' }, '回收站'),
          ),
          h('button', { id: 'refresh', type: 'button' }, icon(React, 'refresh'), '刷新'),
        ),
      ),
      h('div', { id: 'books', className: 'books' }),
      h(
        'section',
        { id: 'library-empty', className: 'novel-library-empty', hidden: true },
        icon(React, 'book'),
        h('h2', { id: 'library-empty-title' }, '还没有小说'),
        h('p', { id: 'library-empty-message' }, '新建一本，或导入已有作品。'),
      ),
    );
  }
  function AccountHeading() {
    return h(
      'header',
      { className: 'novel-app-heading' },
      h('h1', null, accounts ? '账号与连接设置' : '数据与访问'),
      h(
        'button',
        { type: 'button', onClick: () => navigation.library() },
        icon(React, 'library'),
        '返回书库',
      ),
    );
  }
  function SpaceSummary() {
    return h(
      'section',
      { className: 'novel-space-summary', 'aria-label': '当前写作空间' },
      h(
        'div',
        { className: 'novel-space-heading' },
        h('h2', null, anonymous ? '访客独立空间' : '私人共享空间'),
        h('span', { className: 'novel-mode-badge' }, anonymous ? '浏览器识别' : 'PIN 登录'),
      ),
      h(
        'p',
        null,
        anonymous
          ? '你的书稿、对话和模型配置与其他访客分开保存。'
          : '登录后的电脑和手机共用书稿、对话与模型配置。',
      ),
      h(
        'dl',
        { className: 'novel-space-facts' },
        h(
          'div',
          null,
          h('dt', null, '访问凭证'),
          h('dd', null, anonymous ? '当前浏览器 Cookie' : '你设置的登录 PIN'),
        ),
        h(
          'div',
          null,
          h('dt', null, '换设备'),
          h('dd', null, anonymous ? '进入新的独立空间' : '输入 PIN，继续创作'),
        ),
      ),
    );
  }
  function DeploymentStatus() {
    const [info, setInfo] = React.useState(null);
    const [error, setError] = React.useState('');
    const [loading, setLoading] = React.useState(true);
    const request = React.useRef(null);
    async function reload() {
      request.current?.abort();
      const owner = new AbortController();
      request.current = owner;
      setLoading(true);
      setError('');
      try {
        const response = await fetch('/api/deployment/details', {
          credentials: 'same-origin',
          signal: AbortSignal.any([owner.signal, AbortSignal.timeout(10000)]),
        });
        if (response.status === 401) throw new Error('请重新登录后查看部署信息。');
        if (!response.ok) throw new Error('部署信息暂不可用，未更换数据源。');
        const value = await response.json();
        if (!owner.signal.aborted) setInfo(value);
      } catch (err) {
        if (!owner.signal.aborted) setError(err.message);
      } finally {
        if (!owner.signal.aborted) setLoading(false);
      }
    }
    React.useEffect(() => {
      reload();
      return () => request.current?.abort();
    }, []);
    const fact = (name, text) => h('div', { key: name }, h('dt', null, name), h('dd', null, text));
    return h(
      'section',
      { className: 'novel-account-note novel-deployment', 'aria-label': '服务与存储' },
      h(
        'div',
        { className: 'novel-space-heading' },
        h('h2', null, '服务与存储'),
        h('button', { type: 'button', onClick: reload, disabled: loading }, loading ? '检查中…' : '刷新状态'),
      ),
      error ? h('p', { role: 'status' }, error) : null,
      info
        ? h(
            React.Fragment,
            null,
            h(
              'dl',
              { className: 'novel-space-facts' },
              fact('数据源', '主机 SQLite · 已登录设备共用'),
              fact('公网入口', info.access.publicOrigin || '未配置，仅本机或局域网访问'),
            ),
            h(
              'details',
              null,
              h('summary', null, '查看存储位置与连接'),
              h(
                'dl',
                { className: 'novel-space-facts' },
                fact('数据目录', h('code', null, info.storage.directory)),
                fact('书稿库', h('code', null, info.storage.database)),
                fact('对话目录', h('code', null, info.storage.conversations)),
                fact('配置目录', h('code', null, info.storage.settings)),
                fact('监听', `${info.access.listenHost}:${info.access.port}`),
                fact(
                  '局域网',
                  info.access.lanOrigins.length ? info.access.lanOrigins.join(' · ') : '未开放局域网监听',
                ),
                fact(
                  '连接方式',
                  {
                    lan: '本机 / 局域网直连',
                    'reverse-proxy': '外部 HTTPS 反向代理',
                    'cloudflare-vpc': 'Cloudflare VPC / Tunnel 认证转发',
                  }[info.access.ingress],
                ),
              ),
              info.access.publicOrigin
                ? h(
                    'p',
                    { className: 'novel-app-hint' },
                    '这里只显示入口配置，未声称隧道已连通。公网代理或隧道由部署主机管理，不能仅靠填写网址建立。',
                  )
                : null,
              h(
                'p',
                { className: 'novel-app-hint' },
                '修改部署主机的 novelharness.config.json 后重启生效。更换数据目录不会搬迁旧数据；完整备份需保留整个数据目录。',
              ),
            ),
          )
        : null,
    );
  }
  if (accounts)
    ctx.effect(
      () =>
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'nh-connections', label: () => '账号与连接', order: 3 },
            () => h(DesktopAccount, { embedded: true }),
          ),
        ),
      'novel: account settings',
    );
  function DesktopAccount({ embedded = false }) {
    const [state, setState] = React.useState(null),
      [busy, setBusy] = React.useState(false),
      [notice, setNotice] = React.useState('');
    const [method, setMethod] = React.useState('quick');
    const load = async () => {
      const res = await fetch('/_account/status', { cache: 'no-store' });
      if (!res.ok) throw Error('无法读取账号');
      const data = await res.json();
      if (!data.login) location.replace('/');
      else setState(data);
    };
    React.useEffect(() => {
      const refresh = () => load().catch(() => setNotice('无法读取连接状态'));
      refresh();
      window.addEventListener('focus', refresh);
      return () => window.removeEventListener('focus', refresh);
    }, []);
    async function send(action, data = {}, done) {
      if (busy) return;
      setBusy(true);
      setNotice('');
      try {
        const res = await fetch('/_account/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const out = await res.json();
        if (!res.ok) throw Error(out.error);
        if (action === 'logout') {
          new BroadcastChannel('nh-logout').postMessage('out');
          location.replace('/');
          return;
        }
        await load();
        done?.();
      } catch (e) {
        setNotice(e.message || '请重试');
      } finally {
        setBusy(false);
      }
    }
    function connection(kind, label) {
      const url = state[kind],
        lan = kind === 'lan';
      return h(
        'section',
        { className: 'novel-account-note' },
        h('h2', null, label, h('small', null, url ? '已开启' : '关闭')),
        url
          ? h(
              'div',
              null,
              h('p', null, h('code', null, url)),
              h(
                'div',
                { className: 'nh-connection-row' },
                h(
                  'button',
                  {
                    onClick: () =>
                      navigator.clipboard.writeText(url).then(
                        () => setNotice('地址已复制'),
                        () => setNotice('请手动复制地址'),
                      ),
                  },
                  '复制网址',
                ),
                h(
                  'button',
                  { disabled: busy, onClick: () => send('network', { kind, value: '' }) },
                  '关闭' + label,
                ),
              ),
              h(
                'p',
                null,
                lan
                  ? '首次访问请核对本机证书 SHA-256 指纹。'
                  : state.temporary
                    ? '临时地址在退出后失效，部分实时状态可能延迟。'
                    : '本机入口为 127.0.0.1:3232。请在反向代理启用 WebSocket 并保留 Host。',
              ),
              lan ? h('code', null, state.fingerprint) : null,
            )
          : h(
              'form',
              {
                onSubmit: (e) => {
                  e.preventDefault();
                  send('network', { kind, value: new FormData(e.currentTarget).get('value') });
                },
              },
              lan
                ? h('p', null, '同一网络的电脑或手机可用账号登录。请选择可信的局域网网卡。')
                : h(
                    'div',
                    null,
                    h('p', null, '主机运行期间允许从外网登录。临时网址由 Cloudflare 提供，关闭即失效。'),
                    h(
                      'select',
                      { 'aria-label': '公网方式', value: method, onChange: (e) => setMethod(e.target.value) },
                      h('option', { value: 'quick' }, '临时网址 · 无需域名'),
                      h('option', { value: 'proxy' }, '已有 HTTPS 域名'),
                      h('option', { value: 'cloud' }, 'Cloudflare 免费子域名'),
                    ),
                  ),
              !lan && method === 'cloud'
                ? h(
                    'ol',
                    null,
                    h(
                      'li',
                      null,
                      '在 Cloudflare 创建 Worker，启用 workers.dev 子域名。Workers VPC 处于公测期，请核对套餐和请求额度。',
                    ),
                    h(
                      'li',
                      null,
                      '创建 Tunnel 并在本机运行官方连接器。为 127.0.0.1:3232 建立 HTTP VPC 服务，绑定到 Worker，变量名为 NH。',
                    ),
                    h('li', null, '用以下脚本转发请求，部署后在下方填写 Worker 的 HTTPS 地址。'),
                    h('pre', null, 'export default { fetch(request, env) { return env.NH.fetch(request) } }'),
                  )
                : null,
              !lan && method === 'proxy'
                ? h('p', null, '反向代理到 http://127.0.0.1:3232，保留原始 Host 和 WebSocket 升级头。')
                : null,
              h(
                'div',
                { className: 'nh-connection-row' },
                lan
                  ? h(
                      'select',
                      { name: 'value', 'aria-label': '局域网地址' },
                      state.interfaces.length
                        ? state.interfaces.map((ip) => h('option', { key: ip, value: ip }, ip))
                        : h('option', null, '没有可用网卡'),
                    )
                  : method === 'quick'
                    ? h('input', { type: 'hidden', name: 'value', value: 'quick' })
                    : h('input', {
                        type: 'url',
                        name: 'value',
                        required: true,
                        placeholder: 'https://你的域名',
                        'aria-label': 'HTTPS 域名',
                      }),
                h(
                  'button',
                  {
                    disabled: busy || (lan && !state.interfaces.length),
                    type: 'submit',
                    'data-variant': 'primary',
                  },
                  !lan && method === 'quick' ? '获取临时网址' : '开启' + label,
                ),
              ),
            ),
      );
    }
    return h(
      embedded ? 'section' : 'main',
      {
        className: 'novel-application novel-account nh-connections' + (embedded ? ' nh-embedded' : ''),
        'aria-label': '账号与连接设置',
      },
      embedded ? null : h(AccountHeading),
      notice || busy || state?.warning
        ? h('p', { role: 'status' }, busy ? '正在处理…' : notice || state?.warning)
        : null,
      state
        ? h(
            'section',
            { className: 'novel-account-note' },
            h('h2', null, state.login),
            h('p', null, '书稿、对话和模型配置按账号保存在这台主机上。'),
            h('button', { onClick: () => send('logout'), disabled: busy }, '退出登录'),
          )
        : null,
      state?.manage ? connection('lan', '局域网') : null,
      state?.manage ? connection('public', '公网') : null,
      state?.manage
        ? h(
            'details',
            { className: 'novel-account-note' },
            h('summary', null, '添加独立账号'),
            h(
              'form',
              {
                className: 'nh-connection-row',
                onSubmit: (e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  send('create', Object.fromEntries(new FormData(form)), () => {
                    setNotice('账号已创建');
                    form.reset();
                  });
                },
              },
              h('input', {
                name: 'login',
                'aria-label': '新账号',
                required: true,
                minLength: 2,
                maxLength: 40,
                placeholder: '新账号',
              }),
              h('input', {
                name: 'password',
                'aria-label': '新密码',
                type: 'password',
                autoComplete: 'new-password',
                required: true,
                minLength: 12,
                maxLength: 128,
                placeholder: '密码，至少 12 位',
              }),
              h('button', { disabled: busy }, '创建账号'),
            ),
          )
        : null,
    );
  }

  function Account() {
    if (accounts) return h(DesktopAccount);
    if (anonymous)
      return h(
        'main',
        { className: 'novel-application novel-account', 'aria-label': '数据与访问' },
        h(AccountHeading),
        h(SpaceSummary),
        h(
          'section',
          { className: 'novel-account-note' },
          h('h2', null, '保留访问凭证'),
          h(
            'p',
            null,
            '打开书库时会续期一年。清除 Cookie 或长期未访问导致身份过期后，无法自动找回原空间。请定期备份作品。',
          ),
        ),
        h(
          'section',
          { className: 'novel-account-note' },
          h('h2', null, '作品备份'),
          h('p', null, '各访客仍使用服务器上的独立 SQLite、对话和配置；不是只保存在浏览器里。'),
          h('p', null, '在书库备份单本小说，保留正文、版本、助手对话和附件。PIN 与模型配置由主机加密备份。'),
          h('p', { className: 'novel-app-hint' }, '部署者仍可管理服务器数据，此空间不提供端到端加密。'),
        ),
      );
    const [configured, setConfigured] = React.useState(null),
      [message, setMessage] = React.useState('正在检查账号…'),
      [busy, setBusy] = React.useState(false);
    async function call(data) {
      const response = await fetch('/api/auth/pin', {
        method: data ? 'POST' : 'GET',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
        headers: data ? { 'content-type': 'application/json' } : {},
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '账号请求失败。');
      return result;
    }
    React.useEffect(() => {
      let active = true;
      call()
        .then((state) => {
          if (!active) return;
          if (!state.authenticated) {
            location.assign('/login');
            return;
          }
          setConfigured(state.configured);
          setMessage('');
        })
        .catch((error) => {
          if (active) setMessage(error.message);
        });
      return () => (active = false);
    }, []);
    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget,
        data = Object.fromEntries(new FormData(form));
      if (data.newPin !== data.confirmPin) {
        setMessage('两次输入的新 PIN 不一致。');
        return;
      }
      setBusy(true);
      try {
        await call(data);
        setConfigured(true);
        form.reset();
        const disclosure = form.closest('details');
        if (disclosure) disclosure.open = false;
        setMessage('PIN 已保存，书稿、对话与模型配置未改动。');
      } catch (error) {
        setMessage(error.name === 'TimeoutError' ? '请求超时；如刚保存，请尝试新 PIN。' : error.message);
      } finally {
        setBusy(false);
      }
    }
    const input = (id, name, label, required = true) =>
      h(
        React.Fragment,
        { key: id },
        h('label', { htmlFor: id }, label),
        h('input', {
          id,
          name,
          type: 'password',
          inputMode: 'numeric',
          pattern: '[0-9]{4,12}',
          minLength: 4,
          maxLength: 12,
          autoComplete: name === 'currentPin' ? 'current-password' : 'new-password',
          required,
          disabled: busy,
        }),
      );
    return h(
      'main',
      { className: 'novel-application novel-account', 'aria-label': '数据与访问' },
      h(AccountHeading),
      h(SpaceSummary),
      h(DeploymentStatus),
      h('button', { type: 'button', onClick: () => modelLauncher?.('novel-illustrations') }, '插图生成设置'),
      configured === null
        ? null
        : h(
            'details',
            { className: 'novel-access-details', open: !configured },
            h('summary', null, configured ? '修改登录 PIN' : '设置登录 PIN'),
            h(
              'form',
              { id: 'pin-form', onSubmit: submit },
              configured ? input('current-pin', 'currentPin', '当前 PIN') : null,
              input('new-pin', 'newPin', '新 PIN'),
              input('confirm-pin', 'confirmPin', '再次输入新 PIN'),
              h(
                'button',
                { id: 'save-pin', type: 'submit', disabled: busy },
                configured ? '保存新 PIN' : '设置 PIN',
              ),
              h(
                'p',
                { className: 'novel-app-hint' },
                '4–12 位数字，建议至少 6 位。修改后其他设备需重新登录。',
              ),
              h(
                'p',
                { className: 'novel-app-hint' },
                '忘记 PIN 时，可用部署数据目录中的 owner-key.txt 恢复。',
              ),
            ),
          ),
      h('p', { id: 'message', role: 'status', 'aria-live': 'polite' }, message),
      h(
        'section',
        { className: 'novel-account-note' },
        h('h2', null, '作品备份'),
        h('p', null, '单本作品可在书库导出。完整的书稿、对话和配置由部署者备份数据目录。'),
      ),
      h('form', { method: 'post', action: '/api/auth/logout' }, h('button', { type: 'submit' }, '退出登录')),
    );
  }
  for (const [key, component] of [
    ['novel-library', Library],
    ['novel-account', Account],
  ])
    ctx.effect(
      () => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key }, component)),
      'novel: ' + key,
    );
  // Workspace/preset selection belongs to book creation, not a second coding
  // workspace picker inside a blank writing conversation.
  for (const name of ['conversation.hero.workspace', 'conversation.hero.agentPreset'])
    ctx.effect(
      () => ctx.slots.inject(name, () => ctx.slots.register({ name, priority: -20 }, () => null)),
      'novel: book-owned assistant context',
    );
  return navigation;
}
