import { createHash } from 'node:crypto';
import { validRelativePath } from '../../worker/shared/portable-book.mjs';

const receiptTools = new Set([
  'novel_generate_image',
  'novel_illustration',
  'novel_outline_update',
  'novel_proposal_inspect',
  'novel_proposal_prepare',
  'novel_proposal_submit',
  'novel_run_next',
  'novel_run_submit',
]);
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Mirror the native revisionRound lookup. Each session has a new ID in the
// restored workspace, including when a turn has only native write/edit calls.
function roundId(session, start) {
  return createHash('sha256')
    .update(JSON.stringify([session, start.data.turn, start.seq, start.time]))
    .digest('hex');
}

// Match only the versioned chat envelope sent by task-message.mjs. Never run
// a string replacement over transcripts, manuscripts, instructions or drafts.
function remapTaskPaths(task, source, target) {
  const original = '/workspace/novels/' + source;
  const copy = '/workspace/novels/' + target;
  const path = (value) => {
    if (typeof value !== 'string' || !value.startsWith(original + '/')) return value;
    const relative = value.slice(original.length + 1);
    return validRelativePath(relative) ? copy + '/' + relative : value;
  };
  if (task.book === original) task.book = copy;
  else if (task.book?.id === source && task.book.root === original) {
    task.book.id = target;
    task.book.root = copy;
  } else return;
  for (const key of ['draft', 'target']) if (typeof task[key] === 'string') task[key] = path(task[key]);
  const document = (ref) => {
    if (typeof ref?.path !== 'string') return;
    ref.path = path(ref.path);
    if (Array.isArray(ref.parts)) ref.parts = ref.parts.map(path);
  };
  document(task.target);
  document(task.chapterOutlineSource);
  for (const key of ['references', 'materials']) if (Array.isArray(task[key])) task[key].forEach(document);
}

function taskText(text, source, target) {
  const match = /^(\[novel-task:v([123])\]\n)([^\n]+)(\n\[\/novel-task\]\n)/.exec(text);
  if (!match) return text;
  const [, prefix, version, header, separator] = match;
  const task = parsed(header);
  const link = version === '3' ? 'runId' : version === '2' ? 'proposalId' : null;
  if (
    task?.bookId !== source ||
    typeof task.kind !== 'string' ||
    typeof task.instruction !== 'string' ||
    (link && !/^[a-f0-9-]{36}$/.test(task[link])) ||
    Object.keys(task).join(',') !== 'kind,bookId,instruction' + (link ? ',' + link : '') ||
    JSON.stringify(task) !== header
  )
    return text;
  task.bookId = target;
  let prompt = text.slice(match[0].length);
  const body = parsed(prompt);
  if (
    body?.book === '/workspace/novels/' + source &&
    (body.kind === task.kind || (link === 'proposalId' && body.proposal_id === task.proposalId))
  ) {
    remapTaskPaths(body, source, target);
    prompt = JSON.stringify(body);
  }
  return prefix + JSON.stringify(task) + separator + prompt;
}

export function restoreBookReferences({ sourceId, id, sessions, sessionIds, contents, jobIds }) {
  const rounds = new Map();
  for (const { header, events } of sessions) {
    for (const event of events) {
      if (event?.type !== 'turn/start' || !Number.isSafeInteger(event.data?.turn)) continue;
      const key = roundId(header.id, event);
      if (contents.has('.novel-revisions/' + key + '.json'))
        rounds.set(key, roundId(sessionIds.get(header.id), event));
    }
  }
  // Only schema-owned records are mutable. Signed writing-run authorizations
  // remain historical data and cannot be granted to the new book by a backup.
  for (const [path, bytes] of [...contents]) {
    const trash = /^\.novel-trash\/(\d{13}-[a-f0-9-]{36})\.json$/.exec(path);
    const revision = /^\.novel-revisions\/([a-f0-9]{64})\.json$/.exec(path);
    const proposal = /^drafts\/([a-f0-9-]{36})\.proposal\.json$/.exec(path);
    const key = (trash || revision || proposal)?.[1];
    if (!key) continue;
    const value = parsed(bytes.toString('utf8'));
    if (value?.id !== key || (trash ? value.format !== 'novel-content-action-v1' : value.version !== 1))
      continue;
    let next = path;
    if (proposal) {
      if (value.draft !== 'drafts/' + key + '.md') continue;
      for (const field of ['originSessionId', 'writerSessionId'])
        if (sessionIds.has(value[field])) value[field] = sessionIds.get(value[field]);
      if (sessionIds.has(value.agentRequest?.actor))
        value.agentRequest.actor = sessionIds.get(value.agentRequest.actor);
    } else {
      if (value.bookId !== sourceId) continue;
      value.bookId = id;
      if (revision && rounds.has(key)) {
        value.id = rounds.get(key);
        next = '.novel-revisions/' + value.id + '.json';
        if (contents.has(next))
          throw Object.assign(new Error('备份中的修订记录冲突，未恢复。'), { status: 400 });
        contents.delete(path);
      }
    }
    contents.set(next, Buffer.from(JSON.stringify(value)));
  }

  function toolText(text) {
    const value = parsed(text);
    if (value?.bookId !== sourceId && value?.revisionRound?.bookId !== sourceId) return text;
    if (value.bookId === sourceId) {
      value.bookId = id;
      if (value.task) remapTaskPaths(value.task, sourceId, id);
      if (value.jobId) {
        if (jobIds.has(value.jobId)) value.jobId = jobIds.get(value.jobId);
        else {
          delete value.jobId;
          if (['queued', 'generating', 'retrying'].includes(value.status)) value.status = 'unavailable';
        }
        delete value.progressCallId;
      }
    }
    if (value.revisionRound?.bookId === sourceId) {
      value.revisionRound.bookId = id;
      value.revisionRound.id = rounds.get(value.revisionRound.id) ?? value.revisionRound.id;
    }
    return JSON.stringify(value);
  }
  return (events) => {
    const calls = new Map();
    return events.map((event) => {
      const data = event?.data;
      if (event?.type === 'tool/call') calls.set(data?.callId, data?.name);
      const user = event?.type === 'user/message';
      const message = user ? data : data?.message;
      if (
        !Array.isArray(message?.content) ||
        (!user && (event?.type !== 'tool/result' || !receiptTools.has(calls.get(message.toolCallId))))
      )
        return event;
      const content = message.content.map((part) => {
        if (part?.type !== 'text' || typeof part.text !== 'string') return part;
        const text = user ? taskText(part.text, sourceId, id) : toolText(part.text);
        return text === part.text ? part : { ...part, text };
      });
      return { ...event, data: user ? { ...data, content } : { ...data, message: { ...message, content } } };
    });
  };
}
